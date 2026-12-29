import { expect, test } from 'bun:test'
import { OrderSide } from '@/src/execution/contracts'
import type { AuditFill } from '@/tools/reports/live-profitability/evidence'
import type { ClosedEpisode } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import type { GainQuote } from './gain-quotes'
import { measureJointExposure, replayPositionGains } from './position-gains'

const at = (seconds: number) => new Date(Date.parse('2026-12-28T15:00:00Z') + seconds * 1000).toISOString()
const position = (long = true): ClosedEpisode => {
  const side = long ? OrderSide.Buy : OrderSide.Sell
  const fill = (id: string, seconds: number, price: number, entering = true): AuditFill => ({
    id,
    orderId: entering ? 'parent' : 'close',
    at: at(seconds),
    symbol: 'NVDA',
    side: entering ? side : long ? OrderSide.Sell : OrderSide.Buy,
    priceAtoms: String(price * 1_000_000_000),
    quantityAtoms: '1000000000',
    feeMicros: '1000',
    realizedMicros: '0',
  })
  return {
    entry: {
      id: 'one',
      sleeve: 'JEV_V59',
      symbol: 'NVDA',
      side,
      quantityAtoms: '2000000000',
      holdMinutes: 149,
      signalMicros: '98000000',
      referenceMicros: '99000000',
      xenonTag: 'P2_MID_SEMI',
    },
    entered: [fill('a', 0, 99), fill('b', 6, 101)],
    exited: [fill('c', 5700, long ? 99 : 101, false), fill('d', 5703, 100, false)],
  }
}
const mark = (second: number, priceMicros: number): GainQuote => ({
  entryId: 'one',
  stillDisplayed: true,
  tickAt: at(second),
  eventAt: at(second - 0.1),
  ingestedAt: at(second - 0.05),
  priceMicros: String(priceMicros),
  displayedShares: 2,
})

test('locks a decision to the first mature reversal, independent of later highs or split exits', () => {
  const quotes = [
    mark(9, 101000000),
    mark(60, 100200000),
    mark(4503, 100200000),
    mark(4506, 100500000),
    mark(4518, 100400000),
  ]
  const before = replayPositionGains(position(), quotes)
  const after = replayPositionGains(position(), [...quotes, mark(4602, 107000000)])
  expect(before).toMatchObject({
    possibleTicks: 1897,
    samples: 5,
    actualGrossMicros: '-1000000',
    peak: { grossMicros: '2000000' },
    givebackMicros: '3000000',
    reversal: {
      trigger: { tickAt: at(4506), grossMicros: '1000000' },
      peak: { tickAt: at(9) },
      delayedMarks: [
        { delaySeconds: 3, mark: { tickAt: at(4518) } },
        { delaySeconds: 6, mark: { tickAt: at(4518) } },
        {
          delaySeconds: 12,
          mark: { tickAt: at(4518), grossMicros: '800000' },
          deltaMicros: '1800000',
          deltaAfter2BpsMicros: '1759840',
          deltaAfter5BpsMicros: '1699600',
        },
        { delaySeconds: 30, mark: null, deltaMicros: null },
        { delaySeconds: 60, mark: null, deltaMicros: null },
      ],
    },
  })
  expect(after?.reversal).toEqual(before?.reversal)
  expect(after?.peak?.grossMicros).toBe('14000000')
})

test('measures buy-to-cover gains, keeps negative breaches, and prices the next mark even after a gap down', () => {
  const result = replayPositionGains(position(false), [
    mark(12, 99700000),
    mark(4506, 100100000),
    mark(4518, 101500000),
  ])
  expect(result).toMatchObject({
    side: 'SHORT',
    peak: { grossMicros: '600000' },
    reversal: {
      trigger: { grossMicros: '-200000' },
      delayedMarks: [
        { mark: { tickAt: at(4518) } },
        { mark: { grossMicros: '-3000000' } },
        { deltaMicros: '-2000000', deltaAfter2BpsMicros: '-2040600' },
        { mark: null },
        { mark: null },
      ],
    },
  })
})

test('does not fabricate an exit from a tiny gain, a missing mark or late quotes', () => {
  expect(replayPositionGains(position(), [])?.peak).toBeNull()
  expect(replayPositionGains(position(), [mark(9, 100299999), mark(4506, 99500000)])?.reversal).toBeNull()
  expect(replayPositionGains(position(), [mark(9, 101000000), mark(4506, 100500001)])?.reversal).toBeNull()
  expect(
    replayPositionGains(position(), [
      mark(9, 101000000),
      mark(4506, 100450000),
      mark(4551, 105000000),
    ])?.reversal?.delayedMarks.every((x) => x.mark === null),
  ).toBe(true)
})

test('rejects misbound, off-grid, stale, out-of-window or undersized marks and incomplete fill episodes', () => {
  const p = position()
  const q = mark(12, 100400000)
  for (const marks of [
    [q, q],
    [q, mark(9, 101000000)],
    [mark(6, 100400000)],
    [mark(5700, 100400000)],
    [mark(14, 100400000)],
    [{ ...q, entryId: 'two' }],
    [{ ...q, priceMicros: '0' }],
    [{ ...q, displayedShares: 1 }],
    [{ ...q, eventAt: at(9.999) }],
    [{ ...q, ingestedAt: at(12.001) }],
    [{ ...q, ingestedAt: at(11.8) }],
  ])
    expect(replayPositionGains(p, marks)).toBeNull()
  for (const changed of [
    { ...p, exited: p.exited.slice(0, 1) },
    { ...p, entered: [] },
    { ...p, exited: [p.entered[0]!, p.exited[1]!] },
    { ...p, exited: [p.exited[1]!, p.exited[1]!] },
    { ...p, exited: [{ ...p.exited[0]!, symbol: 'SMH' }, p.exited[1]!] },
  ])
    expect(replayPositionGains(changed, [q])).toBeNull()
})

const hold = (second: number, priceMicros: number) => {
  const { stillDisplayed: _, tickAt, ...q } = mark(second, priceMicros)
  return { ...q, symbol: 'NVDA', side: OrderSide.Buy, observedAt: tickAt }
}

test('keeps HOLD peaks causal and never skips a withdrawn quote in favor of the next mark', () => {
  const holds = [
    hold(6, 150000000),
    hold(8.5, 101000000),
    { ...hold(120, 135000000), displayedShares: 1 },
    { ...hold(200, 135000000), eventAt: at(197.999) },
    hold(4506.5, 100400000),
    hold(5700, 150000000),
  ]
  const received = [
    { ...mark(9, 100500000), stillDisplayed: false },
    mark(4509, 100200000),
    { ...mark(4512, 120000000), stillDisplayed: false },
    mark(4515, 100300000),
    mark(4569, 100600000),
  ]
  const result = replayPositionGains(position(), received, holds)
  expect(result).toMatchObject({
    samples: 5,
    confirmedSamples: 3,
    peak: { grossMicros: '40000000' },
    reversal: {
      trigger: { tickAt: at(4509) },
      delayedMarks: [
        { mark: null, deltaMicros: null, deltaAfter2BpsMicros: null, deltaAfter5BpsMicros: null },
        { mark: { tickAt: at(4515) } },
        { mark: null },
        { mark: null },
        { mark: { tickAt: at(4569) } },
      ],
    },
    controller: {
      status: 'OBSERVED',
      holds: 6,
      samples: 2,
      profitableSamples: 2,
      peak: { grossMicros: '2000000', tickAt: at(8.5) },
      givebackMicros: '3000000',
      reversal: {
        trigger: { tickAt: at(4506.5) },
        delayedMarks: [
          { mark: null, deltaMicros: null, deltaAfter2BpsMicros: null, deltaAfter5BpsMicros: null },
          { mark: { tickAt: at(4515) } },
          { mark: null },
          { mark: null },
          { mark: { tickAt: at(4569) } },
        ],
      },
    },
  })
  expect(replayPositionGains(position(), [], holds)?.controller).toMatchObject({
    status: 'OBSERVED',
    peak: { grossMicros: '2000000' },
  })
})

test('separates confirmed opportunities strictly before the request from prices reached during exit', () => {
  const rows = [
    mark(9, 101000000),
    { ...mark(12, 109000000), stillDisplayed: false },
    mark(15, 101000000),
    mark(4506, 100200000),
    mark(4512, 103000000),
  ]
  const atRequest = replayPositionGains(position(), rows, undefined, [], { exitRequestedAt: at(4506) })
  expect(atRequest).toMatchObject({
    peak: { grossMicros: '18000000' },
    reversal: null,
    exitWindows: {
      beforeExit: {
        confirmedSamples: 2,
        peak: { tickAt: at(9), grossMicros: '2000000' },
        peakLessActualMicros: '3000000',
      },
      duringExit: {
        confirmedSamples: 2,
        peak: { tickAt: at(4512), grossMicros: '6000000' },
        peakLessActualMicros: '7000000',
      },
    },
  })
  const justAfter = at(4506).replace('.000Z', '.000000001Z')
  const later = replayPositionGains(position(), rows, undefined, [], { exitRequestedAt: justAfter })
  expect(later?.exitWindows?.beforeExit.confirmedSamples).toBe(3)
  expect(later?.reversal?.trigger.tickAt).toBe(at(4506))
  expect(later?.exitWindows?.boundary).toBe('EXIT_REQUESTED')
  const observed = replayPositionGains(position(), rows, undefined, [], {
    triggerObservedAt: at(4506),
    exitRequestedAt: justAfter,
  })
  expect(observed?.exitWindows).toMatchObject({
    boundary: 'TRIGGER_OBSERVED',
    splitAt: at(4506),
    beforeExit: { confirmedSamples: 2 },
    duringExit: { confirmedSamples: 2 },
  })
  expect(observed?.reversal).toBeNull()
  for (const triggerObservedAt of [at(5), at(4509), 'invalid'])
    expect(
      replayPositionGains(position(), rows, undefined, [], { triggerObservedAt, exitRequestedAt: justAfter }),
    ).toBeNull()
  expect(replayPositionGains(position(), rows)?.exitWindows).toBeNull()
  for (const invalid of ['invalid', at(5), at(5701)])
    expect(replayPositionGains(position(), rows, undefined, [], { exitRequestedAt: invalid })).toBeNull()
})

test('preserves better fills, missing depth and short-side sign without fabricating an earlier price', () => {
  const p = position(false)
  const rows = [mark(9, 101000000), { ...mark(15, 98000000), stillDisplayed: false }]
  const result = replayPositionGains(p, rows, undefined, [], { exitRequestedAt: at(10) })
  expect(result?.exitWindows).toMatchObject({
    beforeExit: {
      confirmedSamples: 1,
      peak: { grossMicros: '-2000000' },
      peakLessActualMicros: '-1000000',
    },
    duringExit: { confirmedSamples: 0, peak: null, peakLessActualMicros: null },
  })
})

test('finds the best floor across consecutive confirmed ticks separately on each side of the decision', () => {
  const quotes = [9, 12, 15, 18, 21, 24, 27, 30, 33, 36].map((t) =>
    mark(t, t === 9 ? 101000000 : t === 21 ? 102000000 : 103000000),
  )
  const windows = (rows: GainQuote[]) =>
    replayPositionGains(position(), rows, undefined, [], { triggerObservedAt: at(33), exitRequestedAt: at(36) })
      ?.exitWindows
  expect(windows(quotes)?.beforeExit.sampledFloors).toEqual([
    { spanSeconds: 3, best: { from: at(12), through: at(15), grossMicros: '6000000' } },
    { spanSeconds: 15, best: { from: at(12), through: at(27), grossMicros: '4000000' } },
    { spanSeconds: 30, best: null },
  ])
  expect(windows(quotes)?.duringExit.sampledFloors[0]?.best?.from).toBe(at(33))
  for (const broken of [
    quotes.filter((q) => q.tickAt !== at(21)),
    quotes.map((q) => (q.tickAt === at(21) ? { ...q, stillDisplayed: false } : q)),
  ])
    expect(windows(broken)?.beforeExit.sampledFloors[1]?.best).toBeNull()
  const short = replayPositionGains(position(false), quotes, undefined, [], { exitRequestedAt: at(33) })
  expect(short?.exitWindows?.beforeExit.sampledFloors[0]?.best?.grossMicros).toBe('-6000000')
})

test('keeps archive results independent of missing, misbound or unusable HOLD observations', () => {
  const h = hold(30, 101000000)
  const run = (values?: Parameters<typeof replayPositionGains>[2]) =>
    replayPositionGains(position(), [mark(9, 100500000)], values)
  expect(run()?.controller.status).toBe('NO_HOLDS')
  expect(run([{ ...h, displayedShares: 1 }])?.controller.status).toBe('NO_ELIGIBLE_HOLDS')
  for (const rows of [
    null,
    [{ ...h, entryId: 'other' }],
    [{ ...h, side: OrderSide.Sell }],
    [{ ...h, symbol: 'QQQ' }],
    [h, h],
  ]) {
    expect(run(rows)).toMatchObject({
      controller: { status: 'INVALID_EVIDENCE' },
      actualGrossMicros: '-1000000',
      peak: { grossMicros: '1000000' },
    })
  }
})

test('broker marks explain displayed gains separately from visible and executable quotes', () => {
  const p = position()
  const m = { symbol: 'NVDA', at: at(320), quantityAtoms: '2000000000', priceMicros: '103000000' }
  const marks = [m, m, { ...m, at: at(60) }, { ...m, at: at(220), priceMicros: '98000000' }]
  const high = { ...m, priceMicros: '150000000' }
  const ignored = [
    { ...high, at: at(6) },
    { ...high, at: at(5700) },
    { ...high, symbol: 'SMH' },
    { ...high, quantityAtoms: '1000000000' },
    { ...high, quantityAtoms: '-2000000000' },
  ]
  expect(replayPositionGains(p, [], undefined, [...marks, ...ignored])).toMatchObject({
    actualGrossMicros: '-1000000',
    samples: 0,
    peak: null,
    reversal: null,
    broker: {
      status: 'OBSERVED',
      samples: 3,
      profitableSamples: 2,
      peak: { at: at(60), grossMicros: '6000000' },
      givebackMicros: '7000000',
    },
    controller: { status: 'NO_HOLDS' },
  })
  expect(replayPositionGains(p, [], undefined, ignored)?.broker.status).toBe('NO_MARKS')
  expect(replayPositionGains(p, [], undefined, [m, high])?.broker.status).toBe('CONFLICTING_MARKS')
  expect(
    replayPositionGains(position(false), [], undefined, [
      { ...m, quantityAtoms: '-2000000000', priceMicros: '98000000' },
    ])?.broker,
  ).toMatchObject({
    peak: { grossMicros: '4000000' },
    givebackMicros: '5000000',
  })
})

test('excludes partial inventory, distinguishes no overlap, and never counts the same book twice', () => {
  const first = position()
  const second = {
    ...first,
    entry: { ...first.entry, id: 'two', symbol: 'QQQ' },
    entered: first.entered.map((fill) => ({ ...fill, symbol: 'QQQ' })),
    exited: first.exited.map((fill) => ({ ...fill, symbol: 'QQQ' })),
  }
  const quotes = new Map([
    ['one', [mark(9, 99000000)]],
    ['two', [{ ...mark(9, 98000000), entryId: 'two' }]],
  ])
  expect(measureJointExposure([first], quotes).status).toBe('NO_OVERLAP')
  expect(measureJointExposure([second, first], quotes)).toMatchObject({
    partialFillTicks: 1,
    windows: [{ after: at(6), before: at(5700), synchronizedTicks: 1, maxDrawdown: null }],
  })
  expect(measureJointExposure([first, { ...second, entry: { ...second.entry, symbol: 'NVDA' } }], quotes)).toEqual({
    status: 'UNAVAILABLE',
    reason: 'OVERLAPPING_SYMBOL',
  })
})

test('tracks spread-guarded sustained-peak profit lock across archive and controller holds', () => {
  const quoteWithOpp = (
    second: number,
    priceMicros: number,
    oppositePriceMicros: number,
    displayedShares = 2,
  ): GainQuote => ({
    ...mark(second, priceMicros),
    oppositePriceMicros: String(oppositePriceMicros),
    displayedShares,
  })
  const holdWithOpp = (second: number, priceMicros: number, oppositePriceMicros: number, displayedShares = 2) => ({
    ...hold(second, priceMicros),
    oppositePriceMicros: String(oppositePriceMicros),
    displayedShares,
  })
  const archiveQuotes: GainQuote[] = [
    quoteWithOpp(4500, 101_000_000, 101_020_000),
    quoteWithOpp(4506, 101_000_000, 101_020_000),
    quoteWithOpp(4512, 101_000_000, 101_020_000),
    quoteWithOpp(4518, 101_000_000, 101_020_000),
    quoteWithOpp(4530, 99_000_000, 100_000_000), // 100.5bp wide stub — rejected
    quoteWithOpp(4560, 100_400_000, 100_420_000, 1), // shallow (1 < 2) tight stop cross
  ]
  const holds = [
    holdWithOpp(4500, 101_000_000, 101_020_000),
    holdWithOpp(4506, 101_000_000, 101_020_000),
    holdWithOpp(4512, 101_000_000, 101_020_000),
    holdWithOpp(4518, 101_000_000, 101_020_000),
    holdWithOpp(4530, 99_000_000, 100_000_000), // wide stub — rejected
    holdWithOpp(4560, 100_400_000, 100_420_000, 1),
  ]
  const fullOnly = archiveQuotes.filter((q) => q.displayedShares >= 2)
  const before = replayPositionGains(position(), fullOnly, holds, [], undefined, archiveQuotes)
  const after = replayPositionGains(position(), fullOnly, holds, [], undefined, [
    ...archiveQuotes,
    quoteWithOpp(4620, 108_000_000, 108_020_000),
  ])
  expect(before?.profitLock.archive).toMatchObject({
    tightSamples: 5,
    rejectedWideSpreadSamples: 1,
    armed: { tickAt: at(4518), stopPriceMicros: '100500000' },
    triggered: {
      tickAt: at(4560),
      stopPriceMicros: '100500000',
      fillPriceMicros: '100400000',
      displayedShares: 1,
      fullSizeConfirmed: false,
      grossMicros: '800000',
    },
  })
  expect(before?.profitLock.controller).toMatchObject({
    status: 'OBSERVED',
    tightSamples: 5,
    rejectedWideSpreadSamples: 1,
    armed: { stopPriceMicros: '100500000' },
    triggered: { fillPriceMicros: '100400000', fullSizeConfirmed: false },
  })
  expect(after?.profitLock.archive).toEqual(
    before?.profitLock.archive == null
      ? null
      : { ...before.profitLock.archive, samples: before.profitLock.archive.samples + 1 },
  )

  const shortResult = replayPositionGains(position(false), [
    quoteWithOpp(4500, 99_000_000, 98_980_000),
    quoteWithOpp(4506, 99_000_000, 98_980_000),
    quoteWithOpp(4512, 99_000_000, 98_980_000),
    quoteWithOpp(4518, 99_000_000, 98_980_000),
    quoteWithOpp(4560, 99_600_000, 99_580_000),
  ])
  expect(shortResult?.profitLock.archive).toMatchObject({
    armed: { stopPriceMicros: '99500000' },
    triggered: { fillPriceMicros: '99600000', grossMicros: '800000', fullSizeConfirmed: true },
  })
})
