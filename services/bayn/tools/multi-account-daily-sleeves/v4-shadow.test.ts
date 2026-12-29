import { describe, expect, test } from 'bun:test'
import * as restate from '@restatedev/restate-sdk'
import { DateTime, Result } from 'effect'

import { sha256 } from '@/src/hash'
import { buildTrailingBaseline, pureEtfCheckpointMinutes } from '@/src/market-data/intraday/trailing-baseline'
import type { IsoDate } from '@/src/schemas'
import type { IntradayBar } from '@/src/strategy/deterministic-intraday-core/model'
import { makeIntradayAlphaTrailingBaselineQuery } from '@/src/strategy/intraday-alpha/policy'
import { utcInstantFromEpochMillis } from '@/src/time'

const nyTime = (date: string, time: string) =>
  DateTime.toEpochMillis(
    DateTime.makeZonedUnsafe(`${date}T${time}:00Z`, { timeZone: 'America/New_York', adjustForTimeZone: true }),
  )
import type { AuditSession } from '@/tools/reports/live-profitability/evidence'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'
import { closeTime, minuteMs } from './intraday-shadow/data'
import type { ShadowSession, V4AssetShortInfo } from './intraday-shadow/market'
import { ShadowQuoteError, type ShadowQuote } from './intraday-shadow/quotes'
import {
  defaultV4ShadowVariant,
  evaluateV4ShadowTick,
  finalizeV4ShadowSession,
  jevPowerHourVariant,
  learnV4Shadow,
  measureV4Shadow,
  settleV4ShadowCut,
  sipAuditKey,
  v4AllSymbols,
  v4DueTimeForMinute,
  v4EntryShortCheckSymbols,
  v4NextDueMinute,
  v4ShadowCanonicalPolicy,
  v4ShadowHandlers,
  type V4ShadowObjectContext,
  v4ShadowKey,
  v4ShadowPolicy,
  v4ShadowService,
  v4ShadowVariants,
  v4StaggeredTwoPairVariant,
  v4TwoPairScaledVariant,
  type V4ShadowJournal,
  type V4ShadowMarket,
  type V4ShadowSessionReceipt,
} from './v4-shadow'

const makeTradingSessions = (
  dates: readonly { readonly date: string; readonly minutes?: 210 | 390 }[],
): ShadowSession[] =>
  dates.map(({ date, minutes = 390 }) => ({
    session: date,
    openMs: nyTime(date, '09:30'),
    minutes,
  }))

const priorFifteenDates = [
  '2026-11-30',
  '2026-12-01',
  '2026-12-02',
  '2026-12-03',
  '2026-12-04',
  '2026-12-07',
  '2026-12-08',
  '2026-12-09',
  '2026-12-10',
  '2026-12-11',
  '2026-12-14',
  '2026-12-15',
  '2026-12-16',
  '2026-12-17',
  '2026-12-18',
] as const

const mondaySession: ShadowSession = {
  session: '2026-12-21',
  openMs: nyTime('2026-12-21', '09:30'),
  minutes: 390,
}

const tuesdaySession: ShadowSession = {
  session: '2026-12-22',
  openMs: nyTime('2026-12-22', '09:30'),
  minutes: 390,
}

const christmasEveHalfDay: ShadowSession = {
  session: '2026-12-24',
  openMs: nyTime('2026-12-24', '09:30'),
  minutes: 210,
}

const mondayAfterChristmas: ShadowSession = {
  session: '2026-12-28',
  openMs: nyTime('2026-12-28', '09:30'),
  minutes: 390,
}

const buildPriorDailyAndNoise = (priorSessions: readonly ShadowSession[]) => {
  const dailyRows = v4ShadowCanonicalPolicy.equitySymbols.flatMap((symbol, idx) => {
    const base = 100 + idx * 5
    return priorSessions.map((s, d) => ({
      symbol,
      sessionDate: s.session as IsoDate,
      open: base,
      high: base * 1.015,
      low: base * 0.985,
      close: base + (d % 2 === 0 ? 0.2 : -0.2),
    }))
  })
  const noiseDaily = (['QQQ', 'SMH'] as const).flatMap((symbol) => {
    const base = symbol === 'QQQ' ? 500 : 250
    return priorSessions.map((s) => ({
      symbol,
      sessionDate: s.session as IsoDate,
      open: base,
      high: base * 1.01,
      low: base * 0.99,
      close: base,
    }))
  })
  const noiseCheckpoints = (['QQQ', 'SMH'] as const).flatMap((symbol) => {
    const base = symbol === 'QQQ' ? 500 : 250
    return priorSessions.flatMap((s) =>
      pureEtfCheckpointMinutes
        .filter((cp) => cp <= s.minutes)
        .map((cp) => ({
          symbol,
          sessionDate: s.session as IsoDate,
          minuteFromOpen: cp,
          // Tight ~0.4% average swing so a +1.0% breakout cleanly clears 1.2x band
          close: base * 1.004,
        })),
    )
  })
  return { equityDaily: dailyRows, noiseDaily, noiseCheckpoints }
}

const makeShortableAssets = (
  symbols: readonly string[],
  observedAt: string,
): Readonly<Record<string, V4AssetShortInfo>> =>
  Object.fromEntries(
    symbols.map((symbol) => [
      symbol,
      {
        symbol,
        assetActive: true,
        tradable: true,
        marginable: true,
        shortable: true,
        easyToBorrow: true,
        assetHash: sha256(`asset:${symbol}`),
        observedAt,
      },
    ]),
  )

const barAt = (price: number, opts?: { readonly high?: number; readonly low?: number }): IntradayBar => ({
  open: price,
  high: opts?.high ?? price * 1.0005,
  low: opts?.low ?? price * 0.9995,
  close: price,
  vwap: price,
  volume: 10_000,
})

interface MockRestateHarness {
  readonly state: Map<string, unknown>
  readonly sends: {
    readonly service: string
    readonly method: string
    readonly key: string
    readonly parameter: unknown
    readonly delay?: number
  }[]
  readonly ctx: V4ShadowObjectContext
  readonly getNow: () => number
  readonly setNow: (ms: number) => void
  readonly runAllScheduled: (untilMs: number, maxTicks?: number) => Promise<number>
}

const createV4RestateHarness = (
  handlers: ReturnType<typeof v4ShadowHandlers>,
  initialNowMs: number,
): MockRestateHarness => {
  let nowMs = initialNowMs
  const state = new Map<string, unknown>()
  const sends: {
    readonly service: string
    readonly method: string
    readonly key: string
    readonly parameter: unknown
    readonly delay?: number
  }[] = []
  const queue: { readonly at: number; readonly parameter: number }[] = []

  const ctx: V4ShadowObjectContext = {
    key: v4ShadowKey,
    console: {
      log: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    date: {
      now: async () => nowMs,
    },
    get: async <T>(name: string): Promise<T | null> =>
      state.has(name) ? (structuredClone(state.get(name)) as T) : null,
    set: (name: string, value: unknown) => {
      state.set(name, structuredClone(value))
    },
    clear: (name: string) => {
      state.delete(name)
    },
    sleep: async (ms: number) => {
      nowMs += Math.max(0, ms)
    },
    run: async <T>(
      _name: string,
      fn: () => Promise<T>,
      options?: { readonly maxRetryAttempts?: number },
    ): Promise<T> => {
      const attempts = options?.maxRetryAttempts ?? 1
      let lastErr: unknown
      for (let i = 0; i < attempts; i++) {
        try {
          return await fn()
        } catch (err) {
          lastErr = err
        }
      }
      throw new restate.TerminalError(lastErr instanceof Error ? lastErr.message : String(lastErr))
    },
    request: () => ({ attemptCompletedSignal: new AbortController().signal }),
    genericSend: (call: {
      readonly service: string
      readonly method: string
      readonly key: string
      readonly parameter: unknown
      readonly delay?: number
    }) => {
      sends.push(call)
      if (call.service === v4ShadowService && call.method === 'tick' && typeof call.parameter === 'number') {
        queue.push({ at: nowMs + (call.delay ?? 0), parameter: call.parameter })
      }
    },
  }

  const runAllScheduled = async (untilMs: number, maxTicks = 600): Promise<number> => {
    let ticks = 0
    while (ticks < maxTicks) {
      queue.sort((a, b) => a.at - b.at)
      const next = queue[0]
      if (next === undefined || next.at > untilMs) break
      queue.shift()
      nowMs = Math.max(nowMs, next.at)
      await handlers.tick(ctx, next.parameter)
      ticks += 1
    }
    return ticks
  }

  return {
    state,
    sends,
    ctx,
    getNow: () => nowMs,
    setNow: (ms: number) => {
      nowMs = ms
    },
    runAllScheduled,
  }
}

describe('BaynV4Shadow live read-only engine, multi-variant books, half-day, and Restate lifecycle', () => {
  test('full 390m synthetic day E2E: warmup -> Sleeve 1 QQQ breakout + opposite-band exit -> Sleeve 2 multi-variant (IEX miss / SIP pass) -> stop + 15:55 flatten -> 16:20 SIP audit -> scorecard pairing & rolling track', async () => {
    const priorSessions = makeTradingSessions(priorFifteenDates.map((date) => ({ date })))
    const calendar = [...priorSessions, mondaySession, tuesdaySession]
    const { equityDaily, noiseDaily, noiseCheckpoints } = buildPriorDailyAndNoise(priorSessions)

    // Pre-build 390m minute panel for Monday 2026-12-21:
    // - QQQ opens at 500.00; at 10:00 ET (m=29) closes at 506.00 (+1.2% > 1.2*0.4% band -> LONG entry!);
    //   at 10:30 ET (m=59) drops to 494.00 (-1.2% < lower band -> OppositeBandExit!).
    // - SMH stays flat at 250.00 (no breakout).
    // - 17 equities diverge cleanly by 13:30 ET (m=239): first 4 equities oversold (-4%..-2%),
    //   last 4 equities overbought (+4%..+2%), middle flat.
    // - After 13:30 ET, AAPL (most oversold LONG) drops -6% at m=260 to trigger ProtectiveStop;
    //   all other Sleeve 2 legs mean-revert profitably by 15:55 ET (m=384).
    const fullPanel: Record<string, IntradayBar[]> = {}
    for (const symbol of v4AllSymbols) {
      const eqIdx = v4ShadowCanonicalPolicy.equitySymbols.indexOf(
        symbol as (typeof v4ShadowCanonicalPolicy.equitySymbols)[number],
      )
      const base = symbol === 'QQQ' ? 500 : symbol === 'SMH' ? 250 : symbol === 'SPY' ? 600 : 100 + eqIdx * 5
      const series: IntradayBar[] = []
      for (let m = 0; m < 390; m++) {
        if (symbol === 'QQQ') {
          let px = base
          if (m >= 25 && m <= 40) px = 506
          else if (m >= 55 && m <= 65) px = 494
          series.push(barAt(px))
        } else if (symbol === 'SMH' || symbol === 'SPY') {
          series.push(barAt(base))
        } else {
          // Spread out 17 equities so lowest 3 (AAPL, AMD, AMZN) are clearly oversold and highest 3 (TSLA, WDC, SNDK) overbought
          let mult = 1.0
          if (eqIdx === 0)
            mult = m < 230 ? 1.0 : m < 260 ? 0.95 : 0.88 // AAPL drops further -> triggers 500bp stop!
          else if (eqIdx === 1)
            mult = m < 230 ? 1.0 : m < 300 ? 0.96 : 0.985 // AMD bounces -> winner
          else if (eqIdx === 2)
            mult = m < 230 ? 1.0 : m < 300 ? 0.97 : 0.99 // AMZN bounces -> winner
          else if (eqIdx === 14)
            mult = m < 230 ? 1.0 : m < 300 ? 1.03 : 1.01 // SNDK fades -> short winner
          else if (eqIdx === 15)
            mult = m < 230 ? 1.0 : m < 300 ? 1.04 : 1.015 // TSLA fades -> short winner
          else if (eqIdx === 16) mult = m < 230 ? 1.0 : m < 300 ? 1.05 : 1.02 // WDC fades -> short winner
          series.push(barAt(base * mult))
        }
      }
      fullPanel[symbol] = series
    }

    const iexQuoteFor = (symbol: string, atMs: number): ShadowQuote => {
      const m = Math.max(0, Math.min(389, Math.floor((atMs - mondaySession.openMs) / minuteMs) - 1))
      const px = fullPanel[symbol]![m]!.close
      // Make AMZN (eqIdx=2) have a wide 30bp IEX ask at 13:30 ET so it misses the 10bp IEX collar,
      // while SIP below stays tight within 2bp so it PASSES the 10bp SIP collar!
      if (symbol === 'AMZN' && m === 239) {
        return {
          at: utcInstantFromEpochMillis(atMs + 500),
          bid: px * 0.9995,
          ask: px * 1.003,
          bidSize: 100,
          askSize: 100,
        }
      }
      return {
        at: utcInstantFromEpochMillis(atMs + 500),
        bid: px * 0.9999,
        ask: px * 1.0001,
        bidSize: 200,
        askSize: 200,
      }
    }

    const sipQuoteFor = (symbol: string, atMs: number): ShadowQuote => {
      const m = Math.max(0, Math.min(389, Math.floor((atMs - mondaySession.openMs) / minuteMs) - 1))
      const px = fullPanel[symbol]![m]!.close
      return {
        at: utcInstantFromEpochMillis(atMs + 250),
        bid: px * 0.99995,
        ask: px * 1.00005,
        bidSize: 500,
        askSize: 500,
      }
    }

    let sipCalls = 0
    const market: V4ShadowMarket = {
      revision: 'a'.repeat(40),
      calendar: async () => calendar,
      dailyOhlc: async () => equityDaily,
      noiseHistory: async () => ({ dailyRows: noiseDaily, checkpointRows: noiseCheckpoints }),
      bars: async (_day, symbols, afterMinute, throughMinute) =>
        Object.fromEntries(symbols.map((sym) => [sym, fullPanel[sym]!.slice(afterMinute + 1, throughMinute + 1)])),
      shortableAssets: async (symbols) => makeShortableAssets(symbols, utcInstantFromEpochMillis(harness.getNow())),
      indications: async (symbols) =>
        Object.fromEntries(symbols.map((sym) => [sym, iexQuoteFor(sym, harness.getNow())])),
      quotes: async (symbols, afterMs) => Object.fromEntries(symbols.map((sym) => [sym, iexQuoteFor(sym, afterMs)])),
      audit: async (symbols, afterMs) => {
        sipCalls += 1
        return Object.fromEntries(symbols.map((sym) => [sym, sipQuoteFor(sym, afterMs)]))
      },
    }

    const handlers = v4ShadowHandlers(market, v4ShadowVariants)
    const harness = createV4RestateHarness(handlers, mondaySession.openMs - 30 * minuteMs)
    await handlers.ensureScheduled(harness.ctx)
    const ticks = await harness.runAllScheduled(closeTime(mondaySession) + 25 * minuteMs)
    expect(ticks).toBeGreaterThan(5)
    expect(sipCalls).toBeGreaterThan(0)

    const receipt = await handlers.dayReceipt(harness.ctx, { session: '2026-12-21' })
    expect(receipt).not.toBeNull()
    expect(receipt!.warmedUpBeforeOpen).toBe(true)
    expect(receipt!.auditComplete).toBe(true)
    expect(receipt!.variants.map((v) => v.variantId)).toEqual([
      'v4-baseline',
      'v4-2pair-130',
      'v4-staggered-2pair',
      'jev-power-hour-100',
    ])

    const results = await handlers.results(harness.ctx, { session: '2026-12-21' })
    expect(results?.journal).not.toBeNull()
    const tickets = results!.journal!.tickets

    // 1. Sleeve 1 QQQ entered at m=29 (10:00 ET) and exited via OPPOSITE_BAND at m=59 (10:30 ET)
    const qqqBaseline = tickets.find((t) => t.variantId === 'v4-baseline' && t.symbol === 'QQQ')
    expect(qqqBaseline).toBeDefined()
    expect(qqqBaseline!.decidedMinute).toBe(29)
    expect(qqqBaseline!.exitReason).toBe('OPPOSITE_BAND')
    expect(qqqBaseline!.exitDecidedMinute).toBe(59)
    expect(qqqBaseline!.open).toBe(false)

    // 2. v4-baseline Sleeve 2 entered 3L+3S (6 legs) at m=239 (13:30 ET); AMZN missed IEX 10bp collar but PASSED SIP 10bp collar!
    const baselineS2 = tickets.filter((t) => t.variantId === 'v4-baseline' && t.sleeve === 'MIDDAY_REVERSION')
    expect(baselineS2).toHaveLength(6)
    const amznTicket = baselineS2.find((t) => t.symbol === 'AMZN')
    expect(amznTicket?.iexEntry.status).toBe('collar_miss')
    // AAPL hit its 500bp protective stop at m=260 while the other 5 legs flattened at 15:55 ET (m=384)
    const aaplTicket = baselineS2.find((t) => t.symbol === 'AAPL')
    expect(aaplTicket?.exitReason).toBe('PROTECTIVE_STOP')
    expect(aaplTicket?.exitDecidedMinute).toBe(260)
    expect(amznTicket?.exitReason).toBe('TIMED_FLATTEN')
    expect(amznTicket?.exitDecidedMinute).toBe(384)

    // Verify IEX vs SIP divergence is honestly captured on v4-baseline Sleeve 2:
    const baselineS2Metrics = receipt!.primary.bySleeve.find((s) => s.sleeve === 'MIDDAY_REVERSION')!
    expect(baselineS2Metrics.iex.collarMisses).toBe(1)
    expect(baselineS2Metrics.iex.filledLegs).toBe(5)
    expect(baselineS2Metrics.sip.collarMisses).toBe(0)
    expect(baselineS2Metrics.sip.filledLegs).toBe(6)
    expect(BigInt(baselineS2Metrics.sip.feesMicros)).toBeGreaterThan(0n)

    // 3. Multi-variant books ran independently on the exact same shared tape:
    //    - v4-2pair-130 took 2L+2S = 4 Sleeve 2 legs at 13:30 ET
    //    - v4-staggered-2pair took 4 legs at 13:30 ET (afternoon-1330) + 4 legs at 14:30 ET (afternoon-1430) = 8 Sleeve 2 legs!
    const twoPairS2 = tickets.filter((t) => t.variantId === 'v4-2pair-130' && t.sleeve === 'MIDDAY_REVERSION')
    expect(twoPairS2).toHaveLength(4)
    const staggeredS2 = tickets.filter((t) => t.variantId === 'v4-staggered-2pair' && t.sleeve === 'MIDDAY_REVERSION')
    expect(staggeredS2.filter((t) => t.turnId === 'afternoon-1330')).toHaveLength(4)
    expect(staggeredS2.filter((t) => t.turnId === 'afternoon-1430')).toHaveLength(4)

    const powerHour = tickets.filter((ticket) => ticket.variantId === jevPowerHourVariant.id)
    expect(powerHour).toHaveLength(4)
    expect(powerHour.filter((ticket) => ticket.direction === 'LONG')).toHaveLength(2)
    expect(new Set(powerHour.map((ticket) => ticket.symbol)).size).toBe(4)
    for (const ticket of powerHour) {
      expect(jevPowerHourVariant.equitySymbols).toContain(ticket.symbol)
      expect(ticket.sleeve).toBe('MIDDAY_REVERSION')
      expect(ticket.decidedMinute).toBe(329)
      expect(ticket.exitDecidedMinute).toBe(384)
      expect(ticket.open).toBe(false)
      expect(BigInt(ticket.entryLimitMicros) * BigInt(ticket.shares)).toBeLessThanOrEqual(23_250_000_000n)
    }
    const isolated = [jevPowerHourVariant]
    const fresh = { ...results!.journal!, tickets: [], completedTurnsByVariant: {} }
    expect(v4NextDueMinute(mondaySession, -1, fresh, isolated)).toBe(329)
    expect(v4NextDueMinute(mondaySession, 329, fresh, isolated)).toBeNull()
    expect(v4NextDueMinute(christmasEveHalfDay, -1, fresh, isolated)).toBeNull()
    expect(v4EntryShortCheckSymbols(mondaySession, 329, fresh, isolated)).toEqual([
      'AAPL',
      'AMD',
      'AMZN',
      'AVGO',
      'COHR',
      'GOOGL',
      'INTC',
      'META',
      'MRVL',
      'MSFT',
      'MU',
      'NFLX',
      'NVDA',
      'TSLA',
    ])
    expect(receipt!.primaryVariantId).toBe('v4-baseline')
    const powerSummary = receipt!.variants.find((v) => v.variantId === jevPowerHourVariant.id)!
    expect(powerSummary.sip.closedLegs).toBe(4)
    expect(powerSummary.sip.displayedNetPnlMicros).toBe(powerSummary.sip.netPnlMicros)

    // 4. Scorecard pairing (measureV4Shadow) and rolling track continuity + missed-open reset (learnV4Shadow)
    const auditSession: AuditSession = {
      date: '2026-12-21',
      dayStartAt: '2026-12-21T05:00:00.000Z',
      asOf: '2026-12-21T21:25:00.000Z',
      calendar: {
        openAt: utcInstantFromEpochMillis(mondaySession.openMs),
        closeAt: utcInstantFromEpochMillis(closeTime(mondaySession)),
      },
      expectedSession: null,
      openingEquityMicros: '93000000000',
      positionMarks: [],
      openingPositions: [],
      reconciliation: null,
      entries: [],
      orders: [],
      fills: [],
      controller: [],
      market: { quotes: [], bars: [] },
      postedFeeDebitMicros: '0',
      pendingFees: 0,
      missingFillEvents: 0,
      unverifiedDecisions: 0,
    }
    const day1 = measureV4Shadow(
      'acct-1',
      auditSession,
      { netRealizedMicros: '25000000', alerts: [] },
      {
        strategyProtocol: jevPrograms.JEV_V55.strategyProtocol,
        nextOpen: utcInstantFromEpochMillis(tuesdaySession.openMs),
      },
      receipt,
    )
    expect(day1).not.toBeNull()
    expect(day1!.controlCohort).toBe('JEV_V55')
    expect(BigInt(day1!.sipDeltaVsControlMicros)).toBe(BigInt(receipt!.primary.sip.netPnlMicros) - 25_000_000n)

    const day1V52 = measureV4Shadow(
      'acct-1',
      auditSession,
      { netRealizedMicros: '25000000', alerts: [] },
      {
        strategyProtocol: jevPrograms.JEV_V52.strategyProtocol,
        nextOpen: utcInstantFromEpochMillis(tuesdaySession.openMs),
      },
      receipt,
    )
    expect(day1V52).not.toBeNull()
    expect(day1V52!.controlCohort).toBe('JEV_V52')

    const day1V50 = measureV4Shadow(
      'acct-1',
      auditSession,
      { netRealizedMicros: '25000000', alerts: [] },
      {
        strategyProtocol: jevPrograms.JEV_V50.strategyProtocol,
        nextOpen: utcInstantFromEpochMillis(tuesdaySession.openMs),
      },
      receipt,
    )
    expect(day1V50).not.toBeNull()
    expect(day1V50!.controlCohort).toBe('JEV_V50')

    const learned1 = learnV4Shadow(null, day1!, '2026-12-21T22:00:00.000Z', 'a'.repeat(40))
    expect(learned1).not.toBeNull()
    expect(learned1!.report.continuity).toBe('continuous')
    expect(learned1!.report.rolling.pairedSessions).toBe(1)
    expect(learned1!.report.rolling.variants).toHaveLength(4)
    expect(
      learned1!.report.rolling.variants.find((v) => v.variantId === jevPowerHourVariant.id)?.displayedSipNetMicros,
    ).toBe(powerSummary.sip.netPnlMicros)

    // Missing Tuesday -> Wednesday resets continuity cleanly instead of stitching a gap
    const wednesdayDay = {
      ...day1!,
      date: '2026-12-23' as IsoDate,
      open: utcInstantFromEpochMillis(nyTime('2026-12-23', '09:30')),
      nextOpen: utcInstantFromEpochMillis(christmasEveHalfDay.openMs),
    }
    const learnedGap = learnV4Shadow(learned1!.track, wednesdayDay, '2026-12-23T22:00:00.000Z', 'a'.repeat(40))
    expect(learnedGap).not.toBeNull()
    expect(learnedGap!.report.continuity).toBe('reset')
    expect(learnedGap!.report.rolling.pairedSessions).toBe(1)
  })

  test('13:30 ET Sleeve 1 trigger does not drop Sleeve 2: schedules 13:31 ET (minute 240) and fires Sleeve 2 on the next minute', () => {
    const priorSessions = makeTradingSessions(priorFifteenDates.map((date) => ({ date })))
    const { equityDaily, noiseDaily, noiseCheckpoints } = buildPriorDailyAndNoise(priorSessions)
    const query = makeIntradayAlphaTrailingBaselineQuery(v4ShadowCanonicalPolicy, '2026-12-21' as IsoDate)
    const baseline = Result.getOrThrow(
      buildTrailingBaseline({
        sessionDate: query.sessionDate,
        symbols: query.symbols,
        noiseAreaSymbols: query.noiseAreaSymbols,
        lookbackSessions: query.lookbackSessions,
        minimumSessions: query.minimumSessions,
        checkpointMinutesFromOpen: query.checkpointMinutesFromOpen!,
        includePrev2Close: true,
        dailyRows: [...equityDaily, ...noiseDaily],
        checkpointRows: noiseCheckpoints,
      }),
    )

    // Panel where QQQ stays inside bands until m=239 (13:30 ET!), then breaks out at m=239;
    // equities also have strong cross-sectional dispersion at m=239 and m=240.
    const panel: Record<string, IntradayBar[]> = {}
    for (const sym of v4AllSymbols) {
      const eqIdx = v4ShadowCanonicalPolicy.equitySymbols.indexOf(
        sym as (typeof v4ShadowCanonicalPolicy.equitySymbols)[number],
      )
      const base = sym === 'QQQ' ? 500 : sym === 'SMH' ? 250 : sym === 'SPY' ? 600 : 100 + eqIdx * 5
      panel[sym] = Array.from({ length: 245 }, (_, m) => {
        if (sym === 'QQQ') return barAt(m >= 239 ? 506 : 500)
        if (sym === 'SMH' || sym === 'SPY') return barAt(base)
        const mult = m < 230 ? 1.0 : eqIdx < 3 ? 0.96 : eqIdx >= 14 ? 1.04 : 1.0
        return barAt(base * mult)
      })
    }

    let journal: V4ShadowJournal = {
      session: '2026-12-21',
      minutes: 390,
      openMs: mondaySession.openMs,
      warmedUpBeforeOpen: true,
      baselineHash: 'a'.repeat(64),
      revision: 'a'.repeat(40),
      lastMinute: 238,
      evaluatedTicks: 1,
      missedDecisionWindows: 0,
      barExpected: 0,
      barMissing: 0,
      cuts: [],
      tickets: [],
      takenSleeve1ByVariant: {},
      completedTurnsByVariant: {},
    }

    const t239 = v4DueTimeForMinute(mondaySession, 239)
    const ind239 = Object.fromEntries(
      v4AllSymbols.map((sym) => [
        sym,
        {
          at: utcInstantFromEpochMillis(t239 - 1_000),
          bid: panel[sym]![239]!.close * 0.9999,
          ask: panel[sym]![239]!.close * 1.0001,
          bidSize: 200,
          askSize: 200,
        },
      ]),
    )
    const assets239 = makeShortableAssets(v4AllSymbols, utcInstantFromEpochMillis(t239))

    // Minute 239 (13:30 ET): production-v4 fires Sleeve 1 (QQQ) first
    const cut239 = evaluateV4ShadowTick({
      day: mondaySession,
      throughMinute: 239,
      observedAtMs: t239,
      panel,
      baseline,
      indications: ind239,
      shortableAssets: assets239,
      journal,
      variants: [defaultV4ShadowVariant],
    })
    expect(cut239.entries.some((e) => e.sleeve === 'NOISE_AREA_TREND' && e.symbol === 'QQQ')).toBe(true)
    expect(cut239.entries.some((e) => e.sleeve === 'MIDDAY_REVERSION')).toBe(false)

    journal = settleV4ShadowCut(journal, cut239, ind239)
    // Next due minute MUST be 240 (13:31 ET)
    expect(v4NextDueMinute(mondaySession, journal.lastMinute, journal, [defaultV4ShadowVariant])).toBe(240)

    // Minute 240 (13:31 ET): Sleeve 2 fires cleanly!
    const t240 = v4DueTimeForMinute(mondaySession, 240)
    const ind240 = Object.fromEntries(
      v4AllSymbols.map((sym) => [
        sym,
        {
          at: utcInstantFromEpochMillis(t240 - 1_000),
          bid: panel[sym]![240]!.close * 0.9999,
          ask: panel[sym]![240]!.close * 1.0001,
          bidSize: 200,
          askSize: 200,
        },
      ]),
    )
    const cut240 = evaluateV4ShadowTick({
      day: mondaySession,
      throughMinute: 240,
      observedAtMs: t240,
      panel,
      baseline,
      indications: ind240,
      shortableAssets: makeShortableAssets(v4AllSymbols, utcInstantFromEpochMillis(t240)),
      journal,
      variants: [defaultV4ShadowVariant],
    })
    expect(cut240.entries.filter((e) => e.sleeve === 'MIDDAY_REVERSION')).toHaveLength(6)
  })

  test('excludes any symbol missing its actual 09:30 ET opening bar on both Sleeve 1 and Sleeve 2', () => {
    const priorSessions = makeTradingSessions(priorFifteenDates.map((date) => ({ date })))
    const { equityDaily, noiseDaily, noiseCheckpoints } = buildPriorDailyAndNoise(priorSessions)
    const query = makeIntradayAlphaTrailingBaselineQuery(v4ShadowCanonicalPolicy, '2026-12-21' as IsoDate)
    const baseline = Result.getOrThrow(
      buildTrailingBaseline({
        sessionDate: query.sessionDate,
        symbols: query.symbols,
        noiseAreaSymbols: query.noiseAreaSymbols,
        lookbackSessions: query.lookbackSessions,
        minimumSessions: query.minimumSessions,
        checkpointMinutesFromOpen: query.checkpointMinutesFromOpen!,
        includePrev2Close: true,
        dailyRows: [...equityDaily, ...noiseDaily],
        checkpointRows: noiseCheckpoints,
      }),
    )

    const panel: Record<string, (IntradayBar | null)[]> = {}
    for (const sym of v4AllSymbols) {
      const eqIdx = v4ShadowCanonicalPolicy.equitySymbols.indexOf(
        sym as (typeof v4ShadowCanonicalPolicy.equitySymbols)[number],
      )
      const base = sym === 'QQQ' ? 500 : sym === 'SMH' ? 250 : sym === 'SPY' ? 600 : 100 + eqIdx * 5
      panel[sym] = Array.from({ length: 245 }, (_, m) => {
        // Drop minute 0 (09:30 ET opening bar!) on QQQ and AAPL
        if ((sym === 'QQQ' || sym === 'AAPL') && m === 0) return null
        if (sym === 'QQQ') return barAt(m >= 29 ? 506 : 500)
        if (sym === 'SMH' || sym === 'SPY') return barAt(base)
        const mult = m < 230 ? 1.0 : eqIdx === 0 ? 0.9 : eqIdx < 4 ? 0.96 : eqIdx >= 14 ? 1.04 : 1.0
        return barAt(base * mult)
      })
    }

    const journal: V4ShadowJournal = {
      session: '2026-12-21',
      minutes: 390,
      openMs: mondaySession.openMs,
      warmedUpBeforeOpen: true,
      baselineHash: 'a'.repeat(64),
      revision: 'a'.repeat(40),
      lastMinute: 28,
      evaluatedTicks: 1,
      missedDecisionWindows: 0,
      barExpected: 0,
      barMissing: 0,
      cuts: [],
      tickets: [],
      takenSleeve1ByVariant: {},
      completedTurnsByVariant: {},
    }

    const t29 = v4DueTimeForMinute(mondaySession, 29)
    const ind29 = Object.fromEntries(
      v4AllSymbols.map((sym) => [
        sym,
        {
          at: utcInstantFromEpochMillis(t29 - 1_000),
          bid: panel[sym]![29]!.close * 0.9999,
          ask: panel[sym]![29]!.close * 1.0001,
          bidSize: 200,
          askSize: 200,
        },
      ]),
    )
    const cut29 = evaluateV4ShadowTick({
      day: mondaySession,
      throughMinute: 29,
      observedAtMs: t29,
      panel,
      baseline,
      indications: ind29,
      shortableAssets: makeShortableAssets(v4AllSymbols, utcInstantFromEpochMillis(t29)),
      journal,
    })
    // QQQ missed 09:30 ET opening bar -> must NOT trigger Sleeve 1
    expect(cut29.entries.some((e) => e.symbol === 'QQQ')).toBe(false)

    const t239 = v4DueTimeForMinute(mondaySession, 239)
    const ind239 = Object.fromEntries(
      v4AllSymbols.map((sym) => [
        sym,
        {
          at: utcInstantFromEpochMillis(t239 - 1_000),
          bid: panel[sym]![239]!.close * 0.9999,
          ask: panel[sym]![239]!.close * 1.0001,
          bidSize: 200,
          askSize: 200,
        },
      ]),
    )
    const cut239 = evaluateV4ShadowTick({
      day: mondaySession,
      throughMinute: 239,
      observedAtMs: t239,
      panel,
      baseline,
      indications: ind239,
      shortableAssets: makeShortableAssets(v4AllSymbols, utcInstantFromEpochMillis(t239)),
      journal: { ...journal, lastMinute: 238 },
    })
    // AAPL had the steepest drop (-10%) but missed 09:30 ET opening bar -> strictly excluded across ALL 3 variants!
    expect(cut239.entries.some((e) => e.symbol === 'AAPL')).toBe(false)
    expect(cut239.entries.filter((e) => e.variantId === 'v4-baseline' && e.sleeve === 'MIDDAY_REVERSION')).toHaveLength(
      6,
    )
  })

  test('2026-12-24 Christmas Eve 210m half-day skips Sleeve 2, flattens Sleeve 1 at 12:55 ET, audits SIP at 13:20 ET, and rolls cleanly into 2026-12-28 warmup', async () => {
    const priorBeforeXmas = makeTradingSessions([
      ...priorFifteenDates.slice(2).map((date) => ({ date })),
      { date: '2026-12-21' },
      { date: '2026-12-22' },
      { date: '2026-12-23' },
    ])
    const calendar = [...priorBeforeXmas, christmasEveHalfDay, mondayAfterChristmas]
    const halfPanel: Record<string, IntradayBar[]> = {}
    for (const sym of v4AllSymbols) {
      const base = sym === 'QQQ' ? 500 : sym === 'SMH' ? 250 : sym === 'SPY' ? 600 : 120
      halfPanel[sym] = Array.from({ length: 210 }, (_, m) => barAt(sym === 'QQQ' && m >= 29 ? 506 : base))
    }

    const market: V4ShadowMarket = {
      revision: 'b'.repeat(40),
      calendar: async () => calendar,
      dailyOhlc: async (_symbols, start, end) => {
        const span = calendar.filter((s) => s.session >= start && s.session <= end)
        return buildPriorDailyAndNoise(span).equityDaily
      },
      noiseHistory: async (prior) => {
        const built = buildPriorDailyAndNoise(prior)
        return { dailyRows: built.noiseDaily, checkpointRows: built.noiseCheckpoints }
      },
      bars: async (_day, symbols, afterMinute, throughMinute) =>
        Object.fromEntries(symbols.map((sym) => [sym, halfPanel[sym]!.slice(afterMinute + 1, throughMinute + 1)])),
      shortableAssets: async (symbols) => makeShortableAssets(symbols, utcInstantFromEpochMillis(harness.getNow())),
      indications: async (symbols) =>
        Object.fromEntries(
          symbols.map((sym) => {
            const px =
              halfPanel[sym]![
                Math.min(209, Math.max(0, Math.floor((harness.getNow() - christmasEveHalfDay.openMs) / minuteMs) - 1))
              ]!.close
            return [
              sym,
              {
                at: utcInstantFromEpochMillis(harness.getNow() - 500),
                bid: px * 0.9999,
                ask: px * 1.0001,
                bidSize: 100,
                askSize: 100,
              },
            ]
          }),
        ),
      quotes: async (symbols, afterMs) =>
        Object.fromEntries(
          symbols.map((sym) => {
            const px =
              halfPanel[sym]![
                Math.min(209, Math.max(0, Math.floor((afterMs - christmasEveHalfDay.openMs) / minuteMs) - 1))
              ]!.close
            return [
              sym,
              {
                at: utcInstantFromEpochMillis(afterMs + 400),
                bid: px * 0.9999,
                ask: px * 1.0001,
                bidSize: 100,
                askSize: 100,
              },
            ]
          }),
        ),
      audit: async (symbols, afterMs) =>
        Object.fromEntries(
          symbols.map((sym) => {
            const px =
              halfPanel[sym]![
                Math.min(209, Math.max(0, Math.floor((afterMs - christmasEveHalfDay.openMs) / minuteMs) - 1))
              ]!.close
            return [
              sym,
              {
                at: utcInstantFromEpochMillis(afterMs + 200),
                bid: px * 0.99995,
                ask: px * 1.00005,
                bidSize: 300,
                askSize: 300,
              },
            ]
          }),
        ),
    }

    const handlers = v4ShadowHandlers(market, [defaultV4ShadowVariant])
    const harness = createV4RestateHarness(handlers, christmasEveHalfDay.openMs - 30 * minuteMs)
    await handlers.ensureScheduled(harness.ctx)
    // Run through 13:25 ET on 2026-12-24 (210m session + 20m SIP audit -> rolls calendar to 2026-12-28!)
    await harness.runAllScheduled(closeTime(christmasEveHalfDay) + 25 * minuteMs)

    const xmasReceipt = await handlers.dayReceipt(harness.ctx, { session: '2026-12-24' })
    expect(xmasReceipt).not.toBeNull()
    expect(xmasReceipt!.minutes).toBe(210)
    expect(xmasReceipt!.auditComplete).toBe(true)
    const xmasJournal = (await handlers.results(harness.ctx, { session: '2026-12-24' }))!.journal!
    // Sleeve 2 MUST be skipped on 210m half-day
    expect(xmasJournal.tickets.some((t) => t.sleeve === 'MIDDAY_REVERSION')).toBe(false)
    // Sleeve 1 QQQ entered at 10:00 ET (m=29) and flattened at 12:55 ET (m=204 -> elapsed 205 = 210 - 5)
    const qqq = xmasJournal.tickets.find((t) => t.symbol === 'QQQ')
    expect(qqq).toBeDefined()
    expect(qqq!.exitReason).toBe('TIMED_FLATTEN')
    expect(qqq!.exitDecidedMinute).toBe(204)

    // Advance to Monday 2026-12-28 09:10 ET warmup — must cleanly include prior 210m half-day in 14-session baseline!
    await harness.runAllScheduled(mondayAfterChristmas.openMs - 15 * minuteMs)
    const status = await handlers.status(harness.ctx)
    expect(status.session).toBe('2026-12-28')
    expect(status.warmedUp).toBe(true)
    expect(status.warmedUpBeforeOpen).toBe(true)
    expect(status.fault).toBeNull()
  })

  test('replay idempotency on restart during 12s quote wait and graceful SIP audit failure without crashing', async () => {
    const priorSessions = makeTradingSessions(priorFifteenDates.map((date) => ({ date })))
    const calendar = [...priorSessions, mondaySession, tuesdaySession]
    const { equityDaily, noiseDaily, noiseCheckpoints } = buildPriorDailyAndNoise(priorSessions)
    const panel: Record<string, IntradayBar[]> = {}
    for (const sym of v4AllSymbols) {
      const base = sym === 'QQQ' ? 500 : sym === 'SMH' ? 250 : sym === 'SPY' ? 600 : 120
      panel[sym] = Array.from({ length: 390 }, (_, m) => barAt(sym === 'QQQ' && m >= 29 ? 506 : base))
    }

    let sipAttempts = 0
    const market: V4ShadowMarket = {
      revision: 'c'.repeat(40),
      calendar: async () => calendar,
      dailyOhlc: async () => equityDaily,
      noiseHistory: async () => ({ dailyRows: noiseDaily, checkpointRows: noiseCheckpoints }),
      bars: async (_day, symbols, afterMinute, throughMinute) =>
        Object.fromEntries(symbols.map((sym) => [sym, panel[sym]!.slice(afterMinute + 1, throughMinute + 1)])),
      shortableAssets: async (symbols) => makeShortableAssets(symbols, utcInstantFromEpochMillis(harness.getNow())),
      indications: async (symbols) =>
        Object.fromEntries(
          symbols.map((sym) => [
            sym,
            {
              at: utcInstantFromEpochMillis(harness.getNow() - 500),
              bid: panel[sym]![29]!.close * 0.9999,
              ask: panel[sym]![29]!.close * 1.0001,
              bidSize: 100,
              askSize: 100,
            },
          ]),
        ),
      quotes: async (symbols, afterMs) =>
        Object.fromEntries(
          symbols.map((sym) => [
            sym,
            {
              at: utcInstantFromEpochMillis(afterMs + 400),
              bid: panel[sym]![29]!.close * 0.9999,
              ask: panel[sym]![29]!.close * 1.0001,
              bidSize: 100,
              askSize: 100,
            },
          ]),
        ),
      audit: async () => {
        sipAttempts += 1
        throw new ShadowQuoteError({ reason: 'transport', message: 'SIP transient outage', status: 503 })
      },
    }

    const handlers = v4ShadowHandlers(market, [defaultV4ShadowVariant])
    const harness = createV4RestateHarness(handlers, mondaySession.openMs - 30 * minuteMs)
    await handlers.ensureScheduled(harness.ctx)
    await harness.runAllScheduled(closeTime(mondaySession) + 25 * minuteMs)

    // Each unique (symbol, at) retried 3x then marked auditComplete: false without crashing the session rollover
    expect(sipAttempts).toBeGreaterThanOrEqual(6)
    const receipt = await handlers.dayReceipt(harness.ctx, { session: '2026-12-21' })
    expect(receipt).not.toBeNull()
    expect(receipt!.auditComplete).toBe(false)

    // Verify finalizeV4ShadowSession determinism on explicit sipQuotes map
    const journal = (await handlers.results(harness.ctx, { session: '2026-12-21' }))!.journal!
    const qqq = journal.tickets.find((t) => t.symbol === 'QQQ')!
    const explicitSip = {
      [sipAuditKey('QQQ', qqq.decidedAt)]: {
        at: utcInstantFromEpochMillis(qqq.decidedAt + 200),
        bid: 506.0,
        ask: 506.05,
        bidSize: 500,
        askSize: 500,
      },
      [sipAuditKey('QQQ', qqq.exitDecidedAt!)]: {
        at: utcInstantFromEpochMillis(qqq.exitDecidedAt! + 200),
        bid: 507.0,
        ask: 507.05,
        bidSize: 500,
        askSize: 500,
      },
    }
    const r1: V4ShadowSessionReceipt = finalizeV4ShadowSession({
      journal,
      sipQuotes: explicitSip,
      auditComplete: true,
      nextOpenAt: utcInstantFromEpochMillis(tuesdaySession.openMs),
      auditedAt: '2026-12-21T21:20:00.000Z',
      variants: [defaultV4ShadowVariant],
    })
    const r2 = finalizeV4ShadowSession({
      journal,
      sipQuotes: explicitSip,
      auditComplete: true,
      nextOpenAt: utcInstantFromEpochMillis(tuesdaySession.openMs),
      auditedAt: '2026-12-21T21:20:00.000Z',
      variants: [defaultV4ShadowVariant],
    })
    expect(r1.evidenceHash).toBe(r2.evidenceHash)
    expect(BigInt(r1.primary.sip.netPnlMicros)).toBeGreaterThan(0n)
    // The complete journal contains other orders without consolidated quotes.
    expect(r1.primary.sip.missingQuotes).toBeGreaterThan(0)
    expect(r1.primary.sip.displayedNetPnlMicros).toBeNull()
    const exitKey = sipAuditKey('QQQ', qqq.exitDecidedAt!)
    const entryKey = sipAuditKey('QQQ', qqq.decidedAt)
    const displayed = (askSize: number, bidSize: number, repeat = false) =>
      finalizeV4ShadowSession({
        journal: { ...journal, tickets: repeat ? [qqq, { ...qqq, ticketId: 'second' }] : [qqq] },
        sipQuotes: {
          [entryKey]: { ...explicitSip[entryKey]!, askSize },
          [exitKey]: { ...explicitSip[exitKey]!, bidSize },
        },
        auditComplete: true,
        nextOpenAt: r1.nextOpenAt,
        auditedAt: r1.auditedAt,
        variants: [defaultV4ShadowVariant],
      }).primary.sip
    const size = Number(qqq.shares)
    const covered = displayed(size, size)
    expect(covered.displayedNetPnlMicros).toBe(covered.netPnlMicros)
    expect(displayed(size - 1, size).displayedNetPnlMicros).toBeNull()
    expect(displayed(size, size - 1).displayedNetPnlMicros).toBeNull()
    expect(displayed(size * 2, size, true).displayedNetPnlMicros).toBeNull()
    expect(v4TwoPairScaledVariant.sleeve2Turns[0]?.targetPairs).toBe(2)
    expect(v4StaggeredTwoPairVariant.sleeve2Turns).toHaveLength(2)
    expect(v4ShadowPolicy.hash).toMatch(/^[a-f0-9]{64}$/)

    // Codex P2 regression: when an admitted entry has NO SIP exit quote (unresolvedExits = 1),
    // measureV4Shadow MUST reject the receipt (return null) rather than treating it as $0 P&L.
    const unresolvedSip = {
      [sipAuditKey('QQQ', qqq.decidedAt)]: explicitSip[sipAuditKey('QQQ', qqq.decidedAt)]!,
      [sipAuditKey('QQQ', qqq.exitDecidedAt!)]: null,
    }
    const incompleteExitReceipt = finalizeV4ShadowSession({
      journal,
      sipQuotes: unresolvedSip,
      auditComplete: true,
      nextOpenAt: utcInstantFromEpochMillis(tuesdaySession.openMs),
      auditedAt: '2026-12-21T21:20:00.000Z',
      variants: [defaultV4ShadowVariant],
    })
    expect(incompleteExitReceipt.primary.sip.filledLegs).toBe(1)
    expect(incompleteExitReceipt.primary.sip.closedLegs).toBe(0)
    expect(incompleteExitReceipt.primary.sip.unresolvedExits).toBe(1)
    const auditSession: AuditSession = {
      date: '2026-12-21',
      dayStartAt: '2026-12-21T05:00:00.000Z',
      asOf: '2026-12-21T21:25:00.000Z',
      calendar: {
        openAt: utcInstantFromEpochMillis(mondaySession.openMs),
        closeAt: utcInstantFromEpochMillis(closeTime(mondaySession)),
      },
      expectedSession: null,
      openingEquityMicros: '93000000000',
      positionMarks: [],
      openingPositions: [],
      reconciliation: null,
      entries: [],
      orders: [],
      fills: [],
      controller: [],
      market: { quotes: [], bars: [] },
      postedFeeDebitMicros: '0',
      pendingFees: 0,
      missingFillEvents: 0,
      unverifiedDecisions: 0,
    }
    expect(
      measureV4Shadow(
        'acct-1',
        auditSession,
        { netRealizedMicros: '0', alerts: [] },
        {
          strategyProtocol: jevPrograms.JEV_V50.strategyProtocol,
          nextOpen: utcInstantFromEpochMillis(tuesdaySession.openMs),
        },
        incompleteExitReceipt,
      ),
    ).toBeNull()
  })

  test('transient indications failure keeps panel and journal cursor aligned so retry continues session cleanly', async () => {
    const priorSessions = makeTradingSessions(priorFifteenDates.map((date) => ({ date })))
    const calendar = [...priorSessions, mondaySession, tuesdaySession]
    const { equityDaily, noiseDaily, noiseCheckpoints } = buildPriorDailyAndNoise(priorSessions)
    const panel: Record<string, IntradayBar[]> = {}
    for (const sym of v4AllSymbols) {
      const base = sym === 'QQQ' ? 500 : sym === 'SMH' ? 250 : sym === 'SPY' ? 600 : 120
      // QQQ breaks out at 10:30 ET (m=59) after an initial transient indications failure at 10:00 ET (m=29)
      panel[sym] = Array.from({ length: 390 }, (_, m) => barAt(sym === 'QQQ' && m >= 59 ? 506 : base))
    }

    let indicationCalls = 0
    const market: V4ShadowMarket = {
      revision: 'd'.repeat(40),
      calendar: async () => calendar,
      dailyOhlc: async () => equityDaily,
      noiseHistory: async () => ({ dailyRows: noiseDaily, checkpointRows: noiseCheckpoints }),
      bars: async (_day, symbols, afterMinute, throughMinute) =>
        Object.fromEntries(symbols.map((sym) => [sym, panel[sym]!.slice(afterMinute + 1, throughMinute + 1)])),
      shortableAssets: async (symbols) => makeShortableAssets(symbols, utcInstantFromEpochMillis(harness.getNow())),
      indications: async (symbols) => {
        indicationCalls += 1
        if (indicationCalls === 1) {
          throw new ShadowQuoteError({ reason: 'transport', message: 'Transient IEX indication timeout' })
        }
        return Object.fromEntries(
          symbols.map((sym) => {
            const m = Math.max(0, Math.min(389, Math.floor((harness.getNow() - mondaySession.openMs) / minuteMs) - 1))
            const px = panel[sym]![m]!.close
            return [
              sym,
              {
                at: utcInstantFromEpochMillis(harness.getNow() - 500),
                bid: px * 0.9999,
                ask: px * 1.0001,
                bidSize: 100,
                askSize: 100,
              },
            ]
          }),
        )
      },
      quotes: async (symbols, afterMs) =>
        Object.fromEntries(
          symbols.map((sym) => {
            const m = Math.max(0, Math.min(389, Math.floor((afterMs - mondaySession.openMs) / minuteMs) - 1))
            const px = panel[sym]![m]!.close
            return [
              sym,
              {
                at: utcInstantFromEpochMillis(afterMs + 400),
                bid: px * 0.9999,
                ask: px * 1.0001,
                bidSize: 100,
                askSize: 100,
              },
            ]
          }),
        ),
      audit: async (symbols, afterMs) =>
        Object.fromEntries(
          symbols.map((sym) => {
            const m = Math.max(0, Math.min(389, Math.floor((afterMs - mondaySession.openMs) / minuteMs) - 1))
            const px = panel[sym]![m]!.close
            return [
              sym,
              {
                at: utcInstantFromEpochMillis(afterMs + 200),
                bid: px * 0.99995,
                ask: px * 1.00005,
                bidSize: 300,
                askSize: 300,
              },
            ]
          }),
        ),
    }

    const handlers = v4ShadowHandlers(market, [defaultV4ShadowVariant])
    const harness = createV4RestateHarness(handlers, mondaySession.openMs - 30 * minuteMs)
    await handlers.ensureScheduled(harness.ctx)
    await harness.runAllScheduled(closeTime(mondaySession) + 25 * minuteMs)

    expect(indicationCalls).toBeGreaterThan(1)
    const receipt = await handlers.dayReceipt(harness.ctx, { session: '2026-12-21' })
    expect(receipt).not.toBeNull()
    expect(receipt!.auditComplete).toBe(true)
    expect(receipt!.primary.sip.closedLegs).toBeGreaterThanOrEqual(1)
    expect(receipt!.primary.sip.closedLegs).toBe(receipt!.primary.sip.filledLegs)
    expect(receipt!.primary.sip.unresolvedExits).toBe(0)
    const journal = (await handlers.results(harness.ctx, { session: '2026-12-21' }))!.journal!
    const qqq = journal.tickets.find((t) => t.symbol === 'QQQ')
    expect(qqq).toBeDefined()
    expect(qqq!.decidedMinute).toBe(59)
    expect(qqq!.exitReason).toBe('TIMED_FLATTEN')
    expect(qqq!.exitDecidedMinute).toBe(384)
  })

  test('Codex P2 regressions: retains exposure reservation until exit settles and rejects zero-evaluation outage days from paired evidence', async () => {
    const priorSessions = makeTradingSessions(priorFifteenDates.map((date) => ({ date })))
    const calendar = [...priorSessions, mondaySession, tuesdaySession]
    const { equityDaily, noiseDaily, noiseCheckpoints } = buildPriorDailyAndNoise(priorSessions)

    // 1. Outage day: warmup succeeds before open, then EVERY bar fetch throws -> receipt has
    //    warmedUpBeforeOpen: true, evaluatedTicks: 0, evaluationComplete: false -> measureV4Shadow MUST return null!
    const outageMarket: V4ShadowMarket = {
      revision: 'e'.repeat(40),
      calendar: async () => calendar,
      dailyOhlc: async () => equityDaily,
      noiseHistory: async () => ({ dailyRows: noiseDaily, checkpointRows: noiseCheckpoints }),
      bars: async () => {
        throw new Error('Alpaca bars outage all day')
      },
      shortableAssets: async (symbols) =>
        makeShortableAssets(symbols, utcInstantFromEpochMillis(outageHarness.getNow())),
      indications: async () => ({}),
      quotes: async () => ({}),
      audit: async () => ({}),
    }
    const outageHandlers = v4ShadowHandlers(outageMarket, [defaultV4ShadowVariant])
    const outageHarness = createV4RestateHarness(outageHandlers, mondaySession.openMs - 30 * minuteMs)
    await outageHandlers.ensureScheduled(outageHarness.ctx)
    await outageHarness.runAllScheduled(closeTime(mondaySession) + 25 * minuteMs, 600)

    const outageReceipt = await outageHandlers.dayReceipt(outageHarness.ctx, { session: '2026-12-21' })
    expect(outageReceipt).not.toBeNull()
    expect(outageReceipt!.warmedUpBeforeOpen).toBe(true)
    expect(outageReceipt!.evaluatedTicks).toBe(0)
    expect(outageReceipt!.evaluationComplete).toBe(false)
    const auditSession: AuditSession = {
      date: '2026-12-21',
      dayStartAt: '2026-12-21T05:00:00.000Z',
      asOf: '2026-12-21T21:25:00.000Z',
      calendar: {
        openAt: utcInstantFromEpochMillis(mondaySession.openMs),
        closeAt: utcInstantFromEpochMillis(closeTime(mondaySession)),
      },
      expectedSession: null,
      openingEquityMicros: '93000000000',
      positionMarks: [],
      openingPositions: [],
      reconciliation: null,
      entries: [],
      orders: [],
      fills: [],
      controller: [],
      market: { quotes: [], bars: [] },
      postedFeeDebitMicros: '0',
      pendingFees: 0,
      missingFillEvents: 0,
      unverifiedDecisions: 0,
    }
    expect(
      measureV4Shadow(
        'acct-1',
        auditSession,
        { netRealizedMicros: '0', alerts: [] },
        {
          strategyProtocol: jevPrograms.JEV_V50.strategyProtocol,
          nextOpen: utcInstantFromEpochMillis(tuesdaySession.openMs),
        },
        outageReceipt,
      ),
    ).toBeNull()

    // 2. Exposure reservation: when a Sleeve 1 QQQ ticket proposes an exit on m=59 (OppositeBandExit)
    //    AND its gross capacity fills the variant's maxGrossNotionalMicros, evaluateV4ShadowTick MUST keep
    //    that ticket's exposure reserved so a concurrent entry on the same tick cannot exceed maxGrossNotionalMicros!
    const query = makeIntradayAlphaTrailingBaselineQuery(v4ShadowCanonicalPolicy, '2026-12-21' as IsoDate)
    const baseline = Result.getOrThrow(
      buildTrailingBaseline({
        sessionDate: query.sessionDate,
        symbols: query.symbols,
        noiseAreaSymbols: query.noiseAreaSymbols,
        lookbackSessions: query.lookbackSessions,
        minimumSessions: query.minimumSessions,
        checkpointMinutesFromOpen: query.checkpointMinutesFromOpen!,
        includePrev2Close: true,
        dailyRows: [...equityDaily, ...noiseDaily],
        checkpointRows: noiseCheckpoints,
      }),
    )
    const panel: Record<string, IntradayBar[]> = {}
    for (const sym of v4AllSymbols) {
      const base = sym === 'QQQ' ? 500 : sym === 'SMH' ? 250 : sym === 'SPY' ? 600 : 120
      panel[sym] = Array.from({ length: 70 }, (_, m) => {
        if (sym === 'QQQ') return barAt(m === 0 ? 500 : m <= 40 ? 506 : 494)
        if (sym === 'SMH') return barAt(m >= 59 ? 254 : 250) // SMH breaks out on exact same tick QQQ exits!
        return barAt(base)
      })
    }
    const tightCapVariant = {
      ...defaultV4ShadowVariant,
      id: 'v4-tight-cap',
      maxGrossNotionalMicros: '28000000000', // Fits one $27.8k QQQ position with < 1 share of SMH headroom left
    }
    let j: V4ShadowJournal = {
      session: '2026-12-21',
      minutes: 390,
      openMs: mondaySession.openMs,
      warmedUpBeforeOpen: true,
      baselineHash: 'a'.repeat(64),
      revision: 'e'.repeat(40),
      lastMinute: 28,
      evaluatedTicks: 1,
      missedDecisionWindows: 0,
      barExpected: 20,
      barMissing: 0,
      cuts: [],
      tickets: [],
      takenSleeve1ByVariant: {},
      completedTurnsByVariant: {},
    }
    const t29 = v4DueTimeForMinute(mondaySession, 29)
    const mkInd = (m: number, t: number) =>
      Object.fromEntries(
        v4AllSymbols.map((sym) => [
          sym,
          {
            at: utcInstantFromEpochMillis(t - 500),
            bid: panel[sym]![m]!.close * 0.9999,
            ask: panel[sym]![m]!.close * 1.0001,
            bidSize: 200,
            askSize: 200,
          },
        ]),
      )
    const cut29 = evaluateV4ShadowTick({
      day: mondaySession,
      throughMinute: 29,
      observedAtMs: t29,
      panel,
      baseline,
      indications: mkInd(29, t29),
      shortableAssets: makeShortableAssets(v4AllSymbols, utcInstantFromEpochMillis(t29)),
      journal: j,
      variants: [tightCapVariant],
    })
    expect(cut29.entries.map((e) => e.symbol)).toEqual(['QQQ'])
    j = settleV4ShadowCut(j, cut29, mkInd(29, t29))

    // At m=59: QQQ triggers OPPOSITE_BAND exit AND SMH breaks out simultaneously -> SMH MUST be blocked while QQQ exit is still unsettled!
    const t59 = v4DueTimeForMinute(mondaySession, 59)
    const cut59 = evaluateV4ShadowTick({
      day: mondaySession,
      throughMinute: 59,
      observedAtMs: t59,
      panel,
      baseline,
      indications: mkInd(59, t59),
      shortableAssets: makeShortableAssets(v4AllSymbols, utcInstantFromEpochMillis(t59)),
      journal: { ...j, lastMinute: 58 },
      variants: [tightCapVariant],
    })
    expect(cut59.exits.some((e) => e.symbol === 'QQQ' && e.reason === 'OPPOSITE_BAND')).toBe(true)
    expect(cut59.entries.some((e) => e.symbol === 'SMH')).toBe(false)

    // 3. Late-session outage recovery (bars fail all day until 15:58 ET / m=387):
    //    single late catch-up tick skips every entry window -> missedDecisionWindows > 0 ->
    //    evaluationComplete: false -> measureV4Shadow MUST reject (return null).
    const flatPanel: Record<string, IntradayBar[]> = Object.fromEntries(
      v4AllSymbols.map((sym) => [sym, Array.from({ length: 390 }, () => barAt(100))]),
    )
    const lateRecoveryMarket: V4ShadowMarket = {
      revision: 'f'.repeat(40),
      calendar: async () => calendar,
      dailyOhlc: async () => equityDaily,
      noiseHistory: async () => ({ dailyRows: noiseDaily, checkpointRows: noiseCheckpoints }),
      bars: async (_day, symbols, afterMinute, throughMinute) => {
        if (throughMinute < 387) throw new Error('Alpaca bars outage until 15:58 ET')
        return Object.fromEntries(
          symbols.map((sym) => [sym, flatPanel[sym]!.slice(afterMinute + 1, throughMinute + 1)]),
        )
      },
      shortableAssets: async (symbols) => makeShortableAssets(symbols, utcInstantFromEpochMillis(lateHarness.getNow())),
      indications: async () => ({}),
      quotes: async () => ({}),
      audit: async () => ({}),
    }
    const lateHandlers = v4ShadowHandlers(lateRecoveryMarket, [defaultV4ShadowVariant])
    const lateHarness = createV4RestateHarness(lateHandlers, mondaySession.openMs - 30 * minuteMs)
    await lateHandlers.ensureScheduled(lateHarness.ctx)
    await lateHarness.runAllScheduled(closeTime(mondaySession) + 25 * minuteMs, 600)
    const lateReceipt = await lateHandlers.dayReceipt(lateHarness.ctx, { session: '2026-12-21' })
    expect(lateReceipt).not.toBeNull()
    expect(lateReceipt!.evaluatedTicks).toBe(1)
    expect(lateReceipt!.missedDecisionWindows).toBeGreaterThan(0)
    expect(lateReceipt!.evaluationComplete).toBe(false)
    expect(
      measureV4Shadow(
        'acct-1',
        auditSession,
        { netRealizedMicros: '0', alerts: [] },
        {
          strategyProtocol: jevPrograms.JEV_V50.strategyProtocol,
          nextOpen: utcInstantFromEpochMillis(tuesdaySession.openMs),
        },
        lateReceipt,
      ),
    ).toBeNull()
  })

  test('propagates non-terminal errors, clears baseline on rollover, guards post-close drain, and advances alarm keys', async () => {
    const priorSessions = makeTradingSessions(priorFifteenDates.map((date) => ({ date })))
    const calendar = [...priorSessions, mondaySession, tuesdaySession]
    const { equityDaily, noiseDaily, noiseCheckpoints } = buildPriorDailyAndNoise(priorSessions)
    const suspendError = new Error('Simulated Restate suspension')
    let throwSuspend = false
    const market: V4ShadowMarket = {
      revision: 'a'.repeat(40),
      calendar: async () => calendar,
      dailyOhlc: async () => equityDaily,
      noiseHistory: async () => ({ dailyRows: noiseDaily, checkpointRows: noiseCheckpoints }),
      bars: async () => {
        if (throwSuspend) throw suspendError
        return Object.fromEntries(v4AllSymbols.map((s) => [s, []]))
      },
      shortableAssets: async () => ({}),
      indications: async () => ({}),
      quotes: async () => ({}),
      audit: async () => ({}),
    }
    const handlers = v4ShadowHandlers(market, [defaultV4ShadowVariant])
    const baseTime = mondaySession.openMs - 30 * minuteMs
    const state = new Map<string, unknown>()
    const sends: { readonly parameter: number; readonly idempotencyKey?: string }[] = []
    let nowMs = baseTime
    const ctx: V4ShadowObjectContext = {
      key: v4ShadowKey,
      console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      date: { now: async () => nowMs },
      get: async <T>(name: string): Promise<T | null> =>
        state.has(name) ? (structuredClone(state.get(name)) as T) : null,
      set: (name: string, value: unknown) => {
        state.set(name, structuredClone(value))
      },
      clear: (name: string) => {
        state.delete(name)
      },
      sleep: async (ms: number) => {
        nowMs += Math.max(0, ms)
      },
      run: async <T>(_name: string, fn: () => Promise<T>) => fn(),
      request: () => ({ attemptCompletedSignal: new AbortController().signal }),
      genericSend: (call: { readonly parameter: number; readonly idempotencyKey?: string }) => {
        sends.push(call)
      },
    }

    // 1. Non-terminal error propagates without recording a false fault or scheduling a duplicate retry.
    await handlers.ensureScheduled(ctx)
    const initialNext = state.get('next') as number
    await handlers.tick(ctx, initialNext)
    const warmupNext = state.get('next') as number
    nowMs = warmupNext
    await handlers.tick(ctx, warmupNext)
    const baselineKey = `v4:${v4ShadowPolicy.hash}:2026-12-21:baseline`
    expect(state.has(baselineKey)).toBe(true)

    throwSuspend = true
    const entryNext = state.get('next') as number
    const sendCountBefore = sends.length
    nowMs = entryNext
    await expect(handlers.tick(ctx, entryNext)).rejects.toBe(suspendError)
    expect(state.has('fault')).toBe(false)
    expect(sends).toHaveLength(sendCountBefore)

    // 2. Post-close rollover clears baselineKey alongside panelKey.
    throwSuspend = false
    nowMs = closeTime(mondaySession) + 20 * minuteMs
    const closeTickNext = state.get('next') as number
    await handlers.tick(ctx, closeTickNext)
    expect(state.has(baselineKey)).toBe(false)

    // 3. Draining a pending cut across closeTime arms post-close audit without fetching bars.
    const nextWindow = {
      day: mondaySession,
      previous: priorSessions,
      nextOpenAt: utcInstantFromEpochMillis(tuesdaySession.openMs),
    }
    const scheduled = closeTime(mondaySession) - 3_000
    state.set('window', nextWindow)
    state.set('next', scheduled)
    state.set(baselineKey, { synthetic: true })
    state.set(`v4:${v4ShadowPolicy.hash}:2026-12-21:journal`, {
      session: '2026-12-21',
      minutes: 390,
      openMs: mondaySession.openMs,
      warmedUpBeforeOpen: true,
      baselineHash: 'a'.repeat(64),
      revision: 'a'.repeat(40),
      lastMinute: 100,
      evaluatedTicks: 1,
      missedDecisionWindows: 0,
      barExpected: 0,
      barMissing: 0,
      cuts: [],
      tickets: [],
      takenSleeve1ByVariant: {},
      completedTurnsByVariant: {},
    })
    state.set('pending', {
      minute: 101,
      at: closeTime(mondaySession) - 5_000,
      entries: [],
      exits: [],
    })
    nowMs = scheduled
    const drainCtx: V4ShadowObjectContext = {
      ...ctx,
      run: async <T>(_name: string, fn: () => Promise<T>) => {
        nowMs = closeTime(mondaySession) + 1_000
        return fn()
      },
    }
    let barFetches = 0
    const drainHandlers = v4ShadowHandlers(
      {
        ...market,
        bars: async () => {
          barFetches++
          return {}
        },
      },
      [defaultV4ShadowVariant],
    )
    // Advance clock inside sleep so post-drain clock is past closeTime.
    await drainHandlers.tick(
      {
        ...drainCtx,
        sleep: async () => {
          nowMs = closeTime(mondaySession) + 1_000
        },
      },
      scheduled,
    )
    expect(barFetches).toBe(0)
    expect(sends.at(-1)!.parameter).toBe(closeTime(mondaySession) + 20 * minuteMs)
    expect(sends.at(-1)!.parameter).toBeGreaterThan(scheduled)
  })
})
