import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { candidateJevProtocolV59Document } from './protocol'
import { v52CandidateSymbols } from './v47-equity-policy'
import {
  isXenonDecisionOrGraceMinute,
  originatingXenonDecisionMinute,
  xenonEntryOrders,
  xenonEntryOrdersWithFeatures,
  xenonOrders,
} from './xenon-signals'

const { calendar, sessionDate } = streamingFixtureRequest()
const open = '2026-09-04T13:30:00.000Z'
const at = (minute: number) => new Date(Date.parse(open) + minute * 60_000).toISOString()

const priorDates = [
  '2026-08-21',
  '2026-08-24',
  '2026-08-25',
  '2026-08-26',
  '2026-08-27',
  '2026-08-28',
  '2026-08-31',
  '2026-09-01',
  '2026-09-02',
  '2026-09-03',
] as const
const fixture = (m: number, trending = true) => ({
  xenonHistory: priorDates.map((date, index) => ({
    sessionDate: date,
    symbols: Object.fromEntries(
      v52CandidateSymbols.map((symbol) => [
        symbol,
        { close: trending ? 91 + index : 100, rangeBps: 200, volume: symbol === 'QQQ' ? 20_000 : 10_000 },
      ]),
    ),
  })),
  portfolio: { brokerState: { account: { equityMicros: '92905770000' }, positions: [] } },
  snapshot: {
    manifest: { calendar, sessionDate, rangeStartAt: open, rangeEndAt: at(m + 1) },
    bars: v52CandidateSymbols.flatMap((symbol, i) =>
      [0, 1, 29, 150, 180].map((index) => ({
        symbol,
        final: true,
        eventAt: at(index),
        open: 100,
        close: index === 0 ? 100 + i / 100 : index === 150 ? 100 : 101,
        volume: 500,
      })),
    ),
  },
})

const held = (symbol: string, short = false) => ({
  symbol,
  quantityAtoms: short ? '-100000000000' : '100000000000',
  marketPriceMicros: '101000000',
})

describe('v58 Xenon completed-minute signals', () => {
  test('opens the frozen F1 basket from two bars and suppresses W1B after a restart', () => {
    const observation = fixture(1)
    const entries = Result.getOrThrow(xenonEntryOrders(observation))
    expect(entries.map((o) => [o.tag, o.symbol, o.side, o.maxHoldMinutes])).toEqual([
      ['F1_MEGA_HEDGE', 'AAPL', 'SHORT', 119],
      ['F1_DIR_SEMI', 'NVDA', 'LONG', 119],
      ['F1_DIR_SEMI', 'INTC', 'LONG', 119],
      ['F1_DIR_ETF', 'QQQ', 'LONG', 119],
    ])
    const { snapshot } = observation
    const bars = snapshot.bars.filter((bar) => bar.eventAt < at(2)).reverse()
    expect(Result.getOrThrow(xenonEntryOrders({ ...observation, snapshot: { ...snapshot, bars } }))).toEqual(entries)
    expect(Result.getOrThrow(xenonOrders(fixture(29)))).toEqual([])
  })

  test('selects the next eligible F1 hedge without changing the directional legs or originating features', () => {
    const original = fixture(1)
    const baseline = Result.getOrThrow(xenonEntryOrdersWithFeatures(original))
    const observation = {
      ...original,
      snapshot: { ...original.snapshot, bars: [...original.snapshot.bars].reverse() },
    }
    const ranked = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(observation, { eligibleF1Hedge: (order) => order.symbol !== 'AAPL' }),
    )
    expect(ranked[0]?.order).toMatchObject({ symbol: 'AMZN', side: 'SHORT', tag: 'F1_MEGA_HEDGE' })
    expect(ranked[1]?.mac).toBe(baseline[1]?.mac)
    expect(ranked.slice(1)).toEqual(baseline.slice(1))
  })

  test('withholds F1 without an eligible hedge through grace and leaves other sleeves alone', () => {
    const options = { graceMinutes: 2, eligibleF1Hedge: () => false } as const
    for (const minute of [1, 2, 3]) {
      expect(Result.getOrThrow(xenonEntryOrders(fixture(minute), options))).toEqual([])
    }
    for (const other of [fixture(1, false), fixture(29), fixture(180)]) {
      expect(Result.getOrThrow(xenonEntryOrders(other, options))).toEqual(Result.getOrThrow(xenonEntryOrders(other)))
    }
  })

  test('reranks W1A positions for W1B and keeps the exit separate from the ETF entry', () => {
    const opening = Result.getOrThrow(xenonEntryOrders(fixture(1, false)))
    expect(opening.map((o) => o.tag)).toEqual(['F3_W1A_L', 'F3_W1A_L', 'F3_W1A_S', 'F3_W1A_S'])
    const observation = fixture(29, false)
    const positions = opening.map((order) => held(order.symbol, order.side === 'SHORT'))
    const withPositions = {
      ...observation,
      portfolio: { brokerState: { ...observation.portfolio.brokerState, positions } },
    }
    const orders = Result.getOrThrow(xenonOrders(withPositions))
    expect(orders[0]).toEqual({ action: 'EXIT', symbol: opening[1]?.symbol, tag: 'F3_W1B_DROP' })
    expect(orders[1]).toMatchObject({
      action: 'ENTER',
      symbol: 'QQQ',
      side: 'SHORT',
      tag: 'F3_W1B_ETF',
      maxHoldMinutes: 90,
    })
    expect(Result.getOrThrow(xenonEntryOrders(withPositions)).map((order) => order.tag)).toEqual(['F3_W1B_ETF'])
  })

  test('uses the P2 return from m150 to m180 without trading missing or provisional bars', () => {
    const observation = fixture(180)
    const { snapshot } = observation
    const bars = snapshot.bars.map((bar) =>
      bar.symbol === 'NVDA' && bar.eventAt === at(180) ? { ...bar, final: false } : bar,
    )
    const entries = Result.getOrThrow(xenonEntryOrders({ ...observation, snapshot: { ...snapshot, bars } }))
    expect(entries.map((o) => [o.symbol, o.side, o.maxHoldMinutes])).toEqual([
      ['INTC', 'LONG', 149],
      ['SMH', 'LONG', 149],
      ['QQQ', 'LONG', 149],
    ])
    const stale = bars.filter((b) => b.eventAt < at(180))
    expect(Result.getOrThrow(xenonOrders({ ...observation, snapshot: { ...snapshot, bars: stale } }))).toEqual([])
    const positions = [held('MSFT')]
    expect(
      Result.getOrThrow(
        xenonEntryOrders({
          ...observation,
          portfolio: { brokerState: { ...observation.portfolio.brokerState, positions } },
        }),
      ),
    ).toEqual([])
  })

  test('continues only same-minute basket legs with confirmed matching positions', () => {
    for (const minute of [1, 180]) {
      const observation = fixture(minute)
      const entries = Result.getOrThrow(xenonEntryOrders(observation))
      const first = entries[0]
      if (!first) throw new Error('Missing opening leg')
      const filled = (short: boolean) => ({
        ...observation,
        xenonFilledSymbols: [first.symbol],
        portfolio: {
          brokerState: {
            ...observation.portfolio.brokerState,
            positions: [held(first.symbol, short)],
          },
        },
      })
      expect(Result.getOrThrow(xenonEntryOrders(filled(first.side === 'SHORT')))).toEqual(entries.slice(1))
      expect(Result.getOrThrow(xenonEntryOrders(filled(first.side !== 'SHORT')))).toEqual([])
      expect(
        Result.getOrThrow(xenonEntryOrders({ ...filled(first.side === 'SHORT'), xenonFilledSymbols: [] })),
      ).toEqual([])
    }
  })

  test('does not reuse stale signals or trade a non-regular window', () => {
    for (const m of [0, 2, 28, 30, 179, 181]) expect(Result.getOrThrow(xenonOrders(fixture(m)))).toEqual([])
    const observation = fixture(1)
    const { snapshot } = observation
    expect(
      Result.isFailure(
        xenonOrders({
          ...observation,
          snapshot: {
            ...snapshot,
            manifest: { ...snapshot.manifest, rangeStartAt: at(-1) },
          },
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        xenonOrders({
          ...observation,
          snapshot: {
            ...snapshot,
            bars: snapshot.bars.concat(snapshot.bars),
          },
        }),
      ),
    ).toBe(true)
  })

  test('rejects short, reordered, partial, current-day and future histories', () => {
    const observation = fixture(1)
    const h = observation.xenonHistory
    for (const xenonHistory of [
      h.slice(1),
      [...h].reverse(),
      h.map((day) => ({ ...day, symbols: {} })),
      h.map((day, i) => (i === 9 ? { ...day, sessionDate } : day)),
      h.map((day, i) => (i === 9 ? { ...day, sessionDate: '2026-09-08' as const } : day)),
    ])
      expect(Result.isFailure(xenonOrders({ ...observation, xenonHistory }))).toBe(true)
  })

  test('identifies decision and bounded 2m grace minutes cleanly', () => {
    for (const m of [1, 29, 180]) {
      expect(isXenonDecisionOrGraceMinute(m)).toBe(true)
      expect(originatingXenonDecisionMinute(m)).toBe(m)
      expect(isXenonDecisionOrGraceMinute(m, 2)).toBe(true)
      expect(originatingXenonDecisionMinute(m, 2)).toBe(m)
    }
    for (const [m, orig] of [
      [2, 1],
      [3, 1],
      [30, 29],
      [31, 29],
      [181, 180],
      [182, 180],
    ] as const) {
      expect(isXenonDecisionOrGraceMinute(m, 0)).toBe(false)
      expect(originatingXenonDecisionMinute(m, 0)).toBeNull()
      expect(isXenonDecisionOrGraceMinute(m, 2)).toBe(true)
      expect(originatingXenonDecisionMinute(m, 2)).toBe(orig)
    }
    for (const m of [-1, 0, 4, 28, 32, 179, 183, 1.5, Number.NaN]) {
      expect(isXenonDecisionOrGraceMinute(m, 2)).toBe(false)
      expect(originatingXenonDecisionMinute(m, 2)).toBeNull()
    }
  })

  test('extracts exact raw XenonCandidateFeatureContext across all 4 sleeves without altering orders', () => {
    // 1. F1 trending basket at m=1
    const f1Obs = fixture(1, true)
    const f1Entries = Result.getOrThrow(xenonEntryOrders(f1Obs))
    const f1Ctx = Result.getOrThrow(xenonEntryOrdersWithFeatures(f1Obs))
    expect(f1Ctx.map((c) => c.order)).toEqual([...f1Entries])
    expect(f1Ctx[0]).toMatchObject({
      signalLookbackStartMinute: 0,
      signalMinute: 1,
      originatingMinute: 1,
      atr10Bps: 200,
      volScale: 1,
      stopBps: 150,
      mktEr: null,
      rqBps: null,
      originatingBarCloseMicros: 101_000_000n,
    })
    expect(f1Ctx[0]!.mac).toBeGreaterThan(12)
    expect(f1Ctx[0]!.rawSignalValue).toBe(f1Ctx[0]!.mac!)
    expect(f1Ctx[0]!.tobUsd).toBe(45_000)
    expect(f1Ctx[0]!.dvol10Usd).toBeCloseTo(955_000, 3)

    // 2. F3_W1A non-trending basket at m=1
    const w1aObs = fixture(1, false)
    const w1aEntries = Result.getOrThrow(xenonEntryOrders(w1aObs))
    const w1aCtx = Result.getOrThrow(xenonEntryOrdersWithFeatures(w1aObs))
    expect(w1aCtx.map((c) => c.order)).toEqual([...w1aEntries])
    expect(w1aCtx[0]!.mac).toBe(0)
    expect(w1aCtx[0]!.bar0Sc).not.toBeNull()
    expect(w1aCtx[0]!.rawSignalValue).toBe(w1aCtx[0]!.bar0Sc!)
    expect(w1aCtx[0]!.stopBps).toBe(300)
    expect(w1aCtx[0]!.mktEr).toBeNull()
    expect(w1aCtx[0]!.rqBps).toBeNull()

    // 3. F3_W1B_ETF at m=29
    const w1bBase = fixture(29, false)
    const w1bObs = {
      ...w1bBase,
      portfolio: {
        brokerState: {
          ...w1bBase.portfolio.brokerState,
          positions: w1aEntries.map((order) => held(order.symbol, order.side === 'SHORT')),
        },
      },
    }
    const w1bEntries = Result.getOrThrow(xenonEntryOrders(w1bObs))
    const w1bCtx = Result.getOrThrow(xenonEntryOrdersWithFeatures(w1bObs))
    expect(w1bCtx.map((c) => c.order)).toEqual([...w1bEntries])
    expect(w1bCtx).toHaveLength(1)
    expect(w1bCtx[0]!.order.tag).toBe('F3_W1B_ETF')
    expect(w1bCtx[0]!.mktEr).not.toBeNull()
    expect(w1bCtx[0]!.rawSignalValue).toBe(w1bCtx[0]!.mktEr!)
    expect(w1bCtx[0]!.signalLookbackStartMinute).toBe(0)
    expect(w1bCtx[0]!.originatingMinute).toBe(29)
    expect(w1bCtx[0]!.stopBps).toBe(150)

    // 4. P2_MID basket at m=180
    const p2Obs = fixture(180, true)
    const p2Entries = Result.getOrThrow(xenonEntryOrders(p2Obs))
    const p2Ctx = Result.getOrThrow(xenonEntryOrdersWithFeatures(p2Obs))
    expect(p2Ctx.map((c) => c.order)).toEqual([...p2Entries])
    expect(p2Ctx[0]!.signalLookbackStartMinute).toBe(150)
    expect(p2Ctx[0]!.originatingMinute).toBe(180)
    expect(p2Ctx[0]!.rqBps).toBeCloseTo(100, 6)
    expect(p2Ctx[0]!.rawSignalValue).toBeCloseTo(100, 6)
    expect(p2Ctx[0]!.bar0Sc).toBeNull()
    expect(p2Ctx[0]!.mktEr).toBeNull()
    expect(p2Ctx[0]!.stopBps).toBe(150)
  })

  test('bounded 2m grace continuation anchors strictly to originating decision bars', () => {
    // m=1..3 anchored to m=1 (extreme m=2/3 prices ignored)
    const origM1 = fixture(1, true)
    const origM1Entries = Result.getOrThrow(xenonEntryOrders(origM1))
    const firstLeg = origM1Entries[0]!
    for (const graceM of [2, 3] as const) {
      const base = fixture(graceM, true)
      const mutatedBars = [
        ...base.snapshot.bars,
        ...v52CandidateSymbols.map((symbol) => ({
          symbol,
          final: true,
          eventAt: at(graceM),
          open: 100,
          close: graceM === 2 ? 500 : 10,
          volume: 99_999,
        })),
      ]
      const graceObs = {
        ...base,
        snapshot: { ...base.snapshot, bars: mutatedBars },
        xenonFilledSymbols: [firstLeg.symbol],
        portfolio: {
          brokerState: {
            ...base.portfolio.brokerState,
            positions: [held(firstLeg.symbol, firstLeg.side === 'SHORT')],
          },
        },
      }
      // Default v58 graceMinutes=0 stays empty
      expect(Result.getOrThrow(xenonEntryOrders(graceObs))).toEqual([])
      const continued = Result.getOrThrow(xenonEntryOrdersWithFeatures(graceObs, { graceMinutes: 2 }))
      expect(continued.map((c) => c.order)).toEqual(origM1Entries.slice(1))
      expect(continued.every((c) => c.signalMinute === graceM && c.originatingMinute === 1)).toBe(true)
      expect(continued.every((c) => c.originatingBarCloseMicros === 101_000_000n)).toBe(true)
    }
    expect(Result.getOrThrow(xenonEntryOrders(fixture(4, true), { graceMinutes: 2 }))).toEqual([])

    // m=29..31 anchored to m=29 with reconciled W1B ETF continuation
    const w1aEntries = Result.getOrThrow(xenonEntryOrders(fixture(1, false)))
    const w1aPositions = w1aEntries.map((order) => held(order.symbol, order.side === 'SHORT'))
    const w1bAt30 = {
      ...fixture(30, false),
      snapshot: {
        ...fixture(30, false).snapshot,
        bars: [
          ...fixture(30, false).snapshot.bars,
          ...v52CandidateSymbols.map((symbol) => ({
            symbol,
            final: true,
            eventAt: at(30),
            open: 100,
            close: 50,
            volume: 99_999,
          })),
        ],
      },
      portfolio: { brokerState: { ...fixture(30, false).portfolio.brokerState, positions: w1aPositions } },
    }
    expect(Result.getOrThrow(xenonEntryOrders(w1bAt30))).toEqual([])
    const w1bContinued = Result.getOrThrow(xenonEntryOrdersWithFeatures(w1bAt30, { graceMinutes: 2 }))
    expect(w1bContinued.map((c) => [c.order.tag, c.order.symbol, c.order.side])).toEqual([
      ['F3_W1B_ETF', 'QQQ', 'SHORT'],
    ])
    expect(w1bContinued[0]!.signalMinute).toBe(30)
    expect(w1bContinued[0]!.originatingMinute).toBe(29)
    expect(w1bContinued[0]!.originatingBarCloseMicros).toBe(101_000_000n)

    // Once QQQ is marked filled in xenonFilledSymbols, do NOT open a second ETF (IWM)
    // — holds for BOTH graceMinutes=2 AND legacy graceMinutes=0 (prevents duplicate W1B ETF in v58).
    const w1bFilled = {
      ...w1bAt30,
      xenonFilledSymbols: ['QQQ'],
      portfolio: {
        brokerState: {
          ...w1bAt30.portfolio.brokerState,
          positions: [...w1aPositions, held('QQQ', true)],
        },
      },
    }
    expect(Result.getOrThrow(xenonEntryOrders(w1bFilled, { graceMinutes: 2 }))).toEqual([])
    const w1bAt29Filled = {
      ...fixture(29, false),
      xenonFilledSymbols: ['QQQ'],
      portfolio: {
        brokerState: {
          ...fixture(29, false).portfolio.brokerState,
          positions: [...w1aPositions, held('QQQ', true)],
        },
      },
    }
    expect(Result.getOrThrow(xenonEntryOrders(w1bAt29Filled))).toEqual([])
    expect(Result.getOrThrow(xenonEntryOrders(w1bAt29Filled, { graceMinutes: 0 }))).toEqual([])
    // Also holds if F3_W1B_DROP already exited before the successor cycle runs
    const w1bAt29PostDropFilled = {
      ...w1bAt29Filled,
      portfolio: {
        brokerState: {
          ...w1bAt29Filled.portfolio.brokerState,
          positions: [...w1aPositions.slice(0, 1), ...w1aPositions.slice(2), held('QQQ', true)],
        },
      },
    }
    expect(Result.getOrThrow(xenonEntryOrders(w1bAt29PostDropFilled))).toEqual([])
    // Unattributed ETF position without xenonFilledSymbols fails closed
    expect(Result.getOrThrow(xenonEntryOrders({ ...w1bFilled, xenonFilledSymbols: [] }, { graceMinutes: 2 }))).toEqual(
      [],
    )
    // Wrong side on filled ETF fails closed
    expect(
      Result.getOrThrow(
        xenonEntryOrders(
          {
            ...w1bFilled,
            portfolio: {
              brokerState: {
                ...w1bFilled.portfolio.brokerState,
                positions: [...w1aPositions, held('QQQ', false)],
              },
            },
          },
          { graceMinutes: 2 },
        ),
      ),
    ).toEqual([])
    expect(Result.getOrThrow(xenonEntryOrders(fixture(32, false), { graceMinutes: 2 }))).toEqual([])

    // m=180..182 anchored to m=180
    const origP2 = fixture(180, true)
    const origP2Entries = Result.getOrThrow(xenonEntryOrders(origP2))
    const p2First = origP2Entries[0]!
    const p2Grace = {
      ...fixture(182, true),
      xenonFilledSymbols: [p2First.symbol],
      portfolio: {
        brokerState: {
          ...fixture(182, true).portfolio.brokerState,
          positions: [held(p2First.symbol, p2First.side === 'SHORT')],
        },
      },
    }
    expect(Result.getOrThrow(xenonEntryOrders(p2Grace))).toEqual([])
    const p2Continued = Result.getOrThrow(xenonEntryOrdersWithFeatures(p2Grace, { graceMinutes: 2 }))
    expect(p2Continued.map((c) => c.order)).toEqual(origP2Entries.slice(1))
    expect(p2Continued.every((c) => c.signalMinute === 182 && c.originatingMinute === 180)).toBe(true)
    expect(Result.getOrThrow(xenonEntryOrders(fixture(183, true), { graceMinutes: 2 }))).toEqual([])
  })

  test('opt-in rollingOpportunityGate filters weak and capped rolling P2 baskets before Jev emission', () => {
    const makeRollingObs = (minute: number, qqqJump: number, priorRangeBps = 200) => ({
      protocol: candidateJevProtocolV59Document,
      xenonHistory: priorDates.map((date) => ({
        sessionDate: date,
        symbols: Object.fromEntries(
          v52CandidateSymbols.map((symbol) => [
            symbol,
            { close: 100, rangeBps: priorRangeBps, volume: symbol === 'QQQ' ? 20_000 : 10_000 },
          ]),
        ),
      })),
      portfolio: { brokerState: { account: { equityMicros: '92905770000' }, positions: [] } },
      snapshot: {
        manifest: { calendar, sessionDate, rangeStartAt: open, rangeEndAt: at(minute + 1) },
        bars: v52CandidateSymbols.flatMap((symbol) =>
          [0, 1, 15, 29, 45, 46, 150, 180].map((index) => {
            const close = index >= 45 && symbol === 'QQQ' ? 100 + qqqJump : index >= 45 ? 100.5 : 100
            return { symbol, final: true, eventAt: at(index), open: 100, close, volume: 500 }
          }),
        ),
      },
    })

    // Weak signal: QQQ +0.05 = +5 bps < 0.05 * 200 bps = 10 bps
    const weakObs = makeRollingObs(45, 0.05, 200)
    const baselineWeak = Result.getOrThrow(xenonEntryOrdersWithFeatures(weakObs, { graceMinutes: 2 }))
    expect(baselineWeak.length).toBeGreaterThan(0)
    expect(
      Result.getOrThrow(
        xenonEntryOrdersWithFeatures(weakObs, {
          graceMinutes: 2,
          rollingOpportunityGate: { completedP2Baskets: 0 },
        }),
      ),
    ).toEqual([])
    // Omitted option stays bit-identical to baseline
    expect(Result.getOrThrow(xenonEntryOrdersWithFeatures(weakObs, { graceMinutes: 2 }))).toEqual(baselineWeak)

    // Strong signal: QQQ +0.20 = +20 bps >= 10 bps
    const strongObs = makeRollingObs(45, 0.2, 200)
    const baselineStrong = Result.getOrThrow(xenonEntryOrdersWithFeatures(strongObs, { graceMinutes: 2 }))
    expect(baselineStrong.length).toBeGreaterThan(0)
    expect(
      Result.getOrThrow(
        xenonEntryOrdersWithFeatures(strongObs, {
          graceMinutes: 2,
          rollingOpportunityGate: { completedP2Baskets: 0 },
        }),
      ),
    ).toEqual(baselineStrong)

    // Session cap reached blocks 2nd P2 basket before Jev emission
    expect(
      Result.getOrThrow(
        xenonEntryOrdersWithFeatures(strongObs, {
          graceMinutes: 2,
          rollingOpportunityGate: { completedP2Baskets: 1 },
        }),
      ),
    ).toEqual([])

    // Grace continuation of an already-started basket is never disrupted
    const firstLeg = baselineStrong[0]!.order
    const graceObs = {
      ...makeRollingObs(46, 0.2, 200),
      xenonFilledSymbols: [firstLeg.symbol],
      portfolio: {
        brokerState: {
          account: { equityMicros: '92905770000' },
          positions: [held(firstLeg.symbol, firstLeg.side === 'SHORT')],
        },
      },
    }
    expect(
      Result.getOrThrow(
        xenonEntryOrdersWithFeatures(graceObs, {
          graceMinutes: 2,
          rollingOpportunityGate: { completedP2Baskets: 1 },
        }),
      ).map((c) => c.order),
    ).toEqual(baselineStrong.slice(1).map((c) => c.order))

    // Opening (F1) and non-rolling fixed m=180 are untouched
    expect(
      Result.getOrThrow(
        xenonEntryOrders(fixture(1, true), {
          rollingOpportunityGate: { completedP2Baskets: 1 },
        }),
      ),
    ).toEqual(Result.getOrThrow(xenonEntryOrders(fixture(1, true))))
    expect(
      Result.getOrThrow(
        xenonEntryOrders(fixture(180, true), {
          rollingOpportunityGate: { completedP2Baskets: 1 },
        }),
      ),
    ).toEqual(Result.getOrThrow(xenonEntryOrders(fixture(180, true))))

    // When IWM is the top ETF by historical dollar volume and tight equity omits the ETF leg,
    // the gate still uses IWM's ATR10 (400 bps -> 20 bps threshold), not QQQ's (200 bps -> 10 bps).
    const iwmTopSemiOnlyObs = {
      protocol: candidateJevProtocolV59Document,
      xenonHistory: priorDates.map((date) => ({
        sessionDate: date,
        symbols: Object.fromEntries(
          v52CandidateSymbols.map((symbol) => [
            symbol,
            {
              close: 100,
              rangeBps: symbol === 'QQQ' ? 200 : 400,
              volume: symbol === 'IWM' ? 50_000 : symbol === 'QQQ' ? 10_000 : 5_000,
            },
          ]),
        ),
      })),
      portfolio: { brokerState: { account: { equityMicros: '20000000000' }, positions: [] } },
      snapshot: {
        manifest: { calendar, sessionDate, rangeStartAt: open, rangeEndAt: at(46) },
        bars: v52CandidateSymbols.flatMap((symbol) =>
          [0, 1, 15, 29, 45, 46].map((index) => {
            const close = index >= 45 && symbol === 'IWM' ? 100.15 : index >= 45 ? 100.5 : 100
            return { symbol, final: true, eventAt: at(index), open: 100, close, volume: 500 }
          }),
        ),
      },
    }
    const iwmBaseline = Result.getOrThrow(xenonEntryOrdersWithFeatures(iwmTopSemiOnlyObs, { graceMinutes: 2 }))
    expect(iwmBaseline.length).toBeGreaterThan(0)
    expect(iwmBaseline.some((c) => c.order.tag === 'P2_MID_ETF')).toBe(false)
    expect(
      Result.getOrThrow(
        xenonEntryOrdersWithFeatures(iwmTopSemiOnlyObs, {
          graceMinutes: 2,
          rollingOpportunityGate: { completedP2Baskets: 0 },
        }),
      ),
    ).toEqual([])
  })
})
