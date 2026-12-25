import { expect, test } from 'bun:test'
import { replayJevDownside } from '@/tools/research/execution/jev-downside-replay'

const long = {
  symbol: 'INTC',
  side: 'LONG',
  shares: 10,
  entryMicros: 1_000_000_000,
  exitMicros: 1_010_000_000,
  stopMicros: 98_000_000,
  stopLimitMicros: 97_500_000,
  openedAt: '2026-12-18T14:30:12Z',
  activeAt: '2026-12-18T14:31:00.000000001Z',
  closedAt: '2026-12-18T14:34:00Z',
}
const short = {
  symbol: 'NVDA',
  side: 'SHORT',
  shares: 5,
  entryMicros: 500_000_000,
  exitMicros: 515_000_000,
  stopMicros: 102_000_000,
  stopLimitMicros: 102_500_000,
  openedAt: '2026-12-18T14:35:00Z',
  activeAt: '2026-12-18T14:35:00Z',
  closedAt: '2026-12-18T14:36:31Z',
}
const bar = (symbol: string, minute: number, low: number, high: number) => ({
  symbol,
  at: `2026-12-18T14:${minute}:00Z`,
  low,
  high,
})
const tape = {
  feed: 'sip',
  feesMicros: 1_000_000,
  openingEquityMicros: 10_000_000_000,
  trips: [long, short],
  bars: [
    bar('INTC', 31, 97, 100),
    bar('INTC', 32, 98.5, 100),
    bar('INTC', 33, 99, 101),
    bar('NVDA', 32, 96, 100),
    bar('NVDA', 35, 100, 102.5),
    bar('NVDA', 36, 100, 104),
  ],
}

test('fixed-fill controls keep posted fees, stress both legs and only reduce whole shares', () => {
  const report = replayJevDownside(tape)
  expect(report.riskCapUsd).toBe(12)
  expect(report.observed).toMatchObject({
    trades: 2,
    grossUsd: -5,
    netUsd: -6,
    turnoverUsd: 3025,
    stressedNetUsd: -6.3025,
  })
  expect(report.capped).toMatchObject({
    trades: 2,
    grossUsd: -9,
    netUsd: -10,
    turnoverUsd: 2221,
    stressedNetUsd: -10.2221,
  })
  expect(report.longOnly).toMatchObject({ trades: 1, netUsd: 9, stressedNetUsd: 8.799 })
  expect(report.cappedLongOnly).toMatchObject({ trades: 1, netUsd: 5, stressedNetUsd: 4.8794 })
})

test('initial barriers count full interior minutes on the correct side with actual outcomes only', () => {
  const { long, short } = replayJevDownside(tape)
  expect(long).toMatchObject({
    grossUsd: 10,
    interior: { complete: 1 },
    expectedMinutes: 2,
    observedMinutes: 2,
    fullPath: null,
  })
  expect(long.interior.touches?.map(({ trades }) => trades)).toEqual([1, 1, 0, 0])
  expect(long.interior.touches?.[1]).toMatchObject({ distancePct: 75, wins: 1, grossUsd: 10 })
  expect(short).toMatchObject({ grossUsd: -15, interior: { complete: 1, pastLimit: 0 }, expectedMinutes: 1 })
  expect(short.interior.touches?.map(({ trades }) => trades)).toEqual([1, 1, 1, 1])
  expect(short.interior.touches?.[3]).toMatchObject({ distancePct: 125, losses: 1, grossUsd: -15 })
})

test('a realized loss can exceed both initial stop risk and the reduced sizing budget', () => {
  const trip = {
    ...long,
    symbol: 'MU',
    shares: 16,
    entryMicros: 1_608_000_000,
    exitMicros: 1_552_000_000,
  }
  const report = replayJevDownside({
    ...tape,
    trips: [trip],
    bars: [bar('MU', 32, 97.45, 102), bar('MU', 33, 97.5, 99)],
  })
  expect(report.long).toMatchObject({ interior: { pastLimit: 1 }, peakStopRiskUsd: 40, grossUsd: -56 })
  expect(report.capped).toMatchObject({ shares: 4, grossUsd: -14 })
  expect(report.long.interior.touches?.map(({ trades }) => trades)).toEqual([1, 1, 1, 0])
  expect(report.exitsBeyondInitialLimit).toEqual([
    { symbol: 'MU', openedAt: trip.openedAt, limitRiskUsd: 48, grossUsd: -56 },
  ])
})

test('missing and partial windows do not become non-crossings or erase the accounting', () => {
  const report = replayJevDownside({
    ...tape,
    trips: [long, { ...short, closedAt: '2026-12-18T14:35:59Z' }],
    bars: [bar('INTC', 33, 96, 102)],
  })
  expect(report.long).toMatchObject({
    gaps: 1,
    interior: { complete: 0, touches: null },
    observedMinutes: 1,
    expectedMinutes: 2,
  })
  expect(report.short).toMatchObject({ noFullMinute: 1, interior: { complete: 0, touches: null } })
  expect(report.observed.grossUsd).toBe(-5)
})

test('boundary prints include sub-minute holds exactly once, without using the full boundary bar', () => {
  const trip = { ...short, activeAt: '2026-12-18T14:35:12Z', closedAt: '2026-12-18T14:35:44Z' }
  const edge = { ...bar('NVDA', 35, 100, 101), prints: 4, openedAt: short.openedAt }
  const run = (edges: unknown[]) => replayJevDownside({ ...tape, trips: [trip], edges })
  const report = run([edge])
  expect(report.short.interior.touches).toBeNull()
  expect(report.short.fullPath?.touches?.map(({ trades }) => trades)).toEqual([1, 0, 0, 0])
  expect(report.edgeCoverage).toEqual({ windows: 1, prints: 4, empty: 0, missingMinute: 0, outsideMinute: 0 })
  expect(run([{ ...edge, low: null, high: null, prints: 0 }]).short.fullPath?.touches).toBeNull()
  for (const invalid of [
    { ...edge, low: 99.9 },
    { ...edge, high: 103 },
  ]) {
    const mismatch = run([invalid])
    expect(mismatch.edgeCoverage?.outsideMinute).toBe(1)
    expect(mismatch.short.fullPath?.touches).toBeNull()
    expect(mismatch.short.grossUsd).toBe(-15)
  }
  const absent = replayJevDownside({ ...tape, trips: [trip], edges: [edge], bars: [] })
  expect(absent.edgeCoverage?.missingMinute).toBe(1)
  expect(absent.short.fullPath?.touches).toBeNull()
  for (const invalid of [
    [],
    [edge, edge],
    [edge, { ...edge, symbol: 'AAPL' }],
    [{ ...edge, prints: 0 }],
    [{ ...edge, openedAt: long.openedAt }],
  ]) {
    expect(() => run(invalid)).toThrow()
  }
})

test('rejects duplicate evidence, crossed stops, invalid prices and overlapping positions', () => {
  for (const changes of [
    { trips: [long, long] },
    { trips: [{ ...long, activeAt: long.closedAt }] },
    { trips: [{ ...short, stopMicros: 99_000_000 }] },
    { trips: [{ ...long, stopLimitMicros: 98_500_000 }] },
    { bars: [bar('INTC', 33, 100, 99)] },
    { bars: [...tape.bars, { ...bar('INTC', 33, 98, 100), at: '2026-12-18T14:33:00.000Z' }] },
  ])
    expect(() => replayJevDownside({ ...tape, ...changes })).toThrow()
})
