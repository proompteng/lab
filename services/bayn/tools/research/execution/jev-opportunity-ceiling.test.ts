import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { replayJevDownside } from '@/tools/research/execution/jev-downside-replay'
import {
  analyzeJevOpportunityCeiling,
  analyzeJevOpportunityCeilingTapes,
} from '@/tools/research/execution/jev-opportunity-ceiling'

const cliPath = resolve(import.meta.dir, 'jev-opportunity-ceiling.ts')

const bar = (symbol: string, date: string, hour: number, minute: number, low: number, high: number) => ({
  symbol,
  at: `${date}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`,
  low,
  high,
})

const edge = (
  symbol: string,
  date: string,
  hour: number,
  minute: number,
  openedAt: string,
  low: number | null,
  high: number | null,
  prints: number,
) => ({
  symbol,
  at: `${date}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`,
  openedAt,
  low,
  high,
  prints,
})

const longTrip = {
  symbol: 'INTC',
  side: 'LONG' as const,
  shares: 10,
  entryMicros: 1_000_000_000,
  exitMicros: 1_010_000_000,
  stopMicros: 98_000_000,
  stopLimitMicros: 97_500_000,
  openedAt: '2026-12-18T14:30:12Z',
  activeAt: '2026-12-18T14:31:00Z',
  closedAt: '2026-12-18T14:34:00Z',
}

const shortTrip = {
  symbol: 'NVDA',
  side: 'SHORT' as const,
  shares: 5,
  entryMicros: 500_000_000,
  exitMicros: 515_000_000,
  stopMicros: 102_000_000,
  stopLimitMicros: 102_500_000,
  openedAt: '2026-12-18T14:35:00Z',
  activeAt: '2026-12-18T14:35:00Z',
  closedAt: '2026-12-18T14:37:00Z',
}

const baseTape = {
  feed: 'sip' as const,
  feesMicros: 1_000_000,
  openingEquityMicros: 10_000_000_000,
  trips: [longTrip, shortTrip],
  bars: [
    bar('INTC', '2026-12-18', 14, 31, 97, 102.5),
    bar('INTC', '2026-12-18', 14, 32, 98.5, 103),
    bar('INTC', '2026-12-18', 14, 33, 99, 101),
    bar('NVDA', '2026-12-18', 14, 35, 96, 102.5),
    bar('NVDA', '2026-12-18', 14, 36, 98, 104),
  ],
}

test('computes all four hindsight scenarios and cost tiers with exact parity to jev-downside-replay', () => {
  const report = analyzeJevOpportunityCeiling(baseTape)
  const downside = replayJevDownside(baseTape)

  expect(report.schemaVersion).toBe('bayn.jev-opportunity-ceiling.v1')
  expect(report.researchOnly).toBe(true)
  expect(report.diagnosticKind).toBe('hindsight-feasibility-ceiling')
  expect(report.tradableEvidence).toBe(false)
  expect(report.feed).toBe('sip')
  expect(report.tapeCount).toBe(1)
  expect(report.sessionCount).toBe(1)

  const session = report.sessions[0]
  expect(session?.sessionDate).toBe('2026-12-18')
  expect(session?.postedFeesAttribution).toBe('exact')

  // Actual matches replayJevDownside observed exactly (in micros).
  expect(report.total.actual.zeroCostGross).toEqual({
    trades: 2,
    shares: 15,
    grossMicros: -5_000_000,
    turnoverMicros: 3_025_000_000,
  })
  expect(report.total.actual.afterFixedFees).toEqual({
    trades: 2,
    shares: 15,
    grossMicros: -5_000_000,
    turnoverMicros: 3_025_000_000,
    fixedFeesMicros: 1_000_000,
    netMicros: Math.round(downside.observed.netUsd * 1_000_000),
  })
  expect(report.total.actual.afterFixedFeesPlus1Bp).toEqual({
    trades: 2,
    shares: 15,
    grossMicros: -5_000_000,
    turnoverMicros: 3_025_000_000,
    stressBpsPerSide: 1,
    stressMicros: 302_500,
    grossMinusStressMicros: -5_302_500,
    fixedFeesMicros: 1_000_000,
    netMicros: Math.round(downside.observed.stressedNetUsd * 1_000_000),
  })
  expect(report.total.actual.afterFixedFeesPlus2Bp).toEqual({
    trades: 2,
    shares: 15,
    grossMicros: -5_000_000,
    turnoverMicros: 3_025_000_000,
    stressBpsPerSide: 2,
    stressMicros: 605_000,
    grossMinusStressMicros: -5_605_000,
    fixedFeesMicros: 1_000_000,
    netMicros: -6_605_000,
  })

  // Perfect selection keeps only INTC (+10,000,000 gross, turnover 2,010,000,000).
  expect(report.total.perfectSelection.zeroCostGross).toEqual({
    trades: 1,
    shares: 10,
    grossMicros: 10_000_000,
    turnoverMicros: 2_010_000_000,
  })
  expect(report.total.perfectSelection.afterFixedFeesPlus1Bp).toMatchObject({
    trades: 1,
    turnoverMicros: 2_010_000_000,
    stressMicros: 201_000,
    netMicros: 8_799_000,
  })
  expect(report.total.perfectSelection.afterFixedFeesPlus2Bp).toMatchObject({
    trades: 1,
    turnoverMicros: 2_010_000_000,
    stressMicros: 402_000,
    netMicros: 8_598_000,
  })

  // Perfect exits:
  // INTC LONG exits at max high 103 -> 1,030,000,000 notional (+30,000,000 gross, turnover 2,030,000,000)
  // NVDA SHORT exits at min low 96 -> 480,000,000 notional (+20,000,000 gross, turnover 980,000,000)
  // Combined: +50,000,000 gross, turnover 3,010,000,000
  expect(report.total.perfectExits.zeroCostGross).toEqual({
    trades: 2,
    shares: 15,
    grossMicros: 50_000_000,
    turnoverMicros: 3_010_000_000,
  })
  expect(report.total.perfectExits.afterFixedFeesPlus1Bp).toMatchObject({
    stressMicros: 301_000,
    grossMinusStressMicros: 49_699_000,
    netMicros: 48_699_000,
  })
  expect(report.total.perfectExits.afterFixedFeesPlus2Bp).toMatchObject({
    stressMicros: 602_000,
    grossMinusStressMicros: 49_398_000,
    netMicros: 48_398_000,
  })

  // Both trades remain profitable after 2bp stress at perfect exits.
  expect(report.total.perfectBoth).toEqual(report.total.perfectExits)
  expect(report.total.coverage).toEqual({
    fullInteriorMinutes: 5,
    partialMinutes: 0,
    nonEmptyEdgeWindows: 0,
    emptyEdgeWindows: 0,
    edgePrints: 0,
    tripsUsingObservedExtremeExit: 2,
    tripsUsingActualExit: 0,
    tripsWithoutObservedExtrema: 0,
  })
})

test('perfect selection is cost-aware across 0bp, +1bp, and +2bp stress tiers and maintains monotonicity', () => {
  const marginalLong = {
    symbol: 'MSFT',
    side: 'LONG' as const,
    shares: 10,
    entryMicros: 1_000_000_000,
    exitMicros: 1_000_300_000, // +300,000 gross on ~2,000,300,000 turnover (~1.5bp total -> beats 1bp, loses to 2bp)
    stopMicros: 99_000_000,
    stopLimitMicros: 98_500_000,
    openedAt: '2026-12-18T15:00:00Z',
    activeAt: '2026-12-18T15:00:00Z',
    closedAt: '2026-12-18T15:01:00Z',
  }
  const tinyLong = {
    symbol: 'AAPL',
    side: 'LONG' as const,
    shares: 10,
    entryMicros: 1_000_000_000,
    exitMicros: 1_000_100_000, // +100,000 gross on ~2,000,100,000 turnover (~0.5bp total -> beats 0bp, loses to 1bp)
    stopMicros: 99_000_000,
    stopLimitMicros: 98_500_000,
    openedAt: '2026-12-18T15:02:00Z',
    activeAt: '2026-12-18T15:02:00Z',
    closedAt: '2026-12-18T15:03:00Z',
  }
  const tape = {
    ...baseTape,
    feesMicros: 500_000,
    trips: [marginalLong, tinyLong],
    bars: [bar('MSFT', '2026-12-18', 15, 0, 99.5, 100.03), bar('AAPL', '2026-12-18', 15, 2, 99.5, 100.01)],
  }
  const report = analyzeJevOpportunityCeiling(tape)
  expect(report.total.perfectSelection.zeroCostGross.trades).toBe(2)
  expect(report.total.perfectSelection.afterFixedFeesPlus1Bp.trades).toBe(1)
  expect(report.total.perfectSelection.afterFixedFeesPlus1Bp.grossMicros).toBe(300_000)
  expect(report.total.perfectSelection.afterFixedFeesPlus2Bp.trades).toBe(0)
  expect(report.total.perfectSelection.afterFixedFeesPlus2Bp.turnoverMicros).toBe(0)
  expect(report.total.perfectSelection.afterFixedFeesPlus2Bp.netMicros).toBe(-500_000)

  for (const tier of ['afterFixedFees', 'afterFixedFeesPlus1Bp', 'afterFixedFeesPlus2Bp'] as const) {
    const a = report.total.actual[tier].netMicros ?? Number.NEGATIVE_INFINITY
    const s = report.total.perfectSelection[tier].netMicros ?? Number.NEGATIVE_INFINITY
    const e = report.total.perfectExits[tier].netMicros ?? Number.NEGATIVE_INFINITY
    const b = report.total.perfectBoth[tier].netMicros ?? Number.NEGATIVE_INFINITY
    expect(a).toBeLessThanOrEqual(s)
    expect(s).toBeLessThanOrEqual(b)
    expect(a).toBeLessThanOrEqual(e)
    expect(e).toBeLessThanOrEqual(b)
  }
})

test('uses partial-minute edges strictly, ignores full boundary bar extrema, and handles empty edges and disjoint same-minute trips', () => {
  const first = {
    symbol: 'NVDA',
    side: 'LONG' as const,
    shares: 10,
    entryMicros: 1_000_000_000,
    exitMicros: 1_005_000_000,
    stopMicros: 98_000_000,
    stopLimitMicros: 97_500_000,
    openedAt: '2026-12-18T14:35:05Z',
    activeAt: '2026-12-18T14:35:10Z',
    closedAt: '2026-12-18T14:35:25Z',
  }
  const second = {
    symbol: 'NVDA',
    side: 'SHORT' as const,
    shares: 10,
    entryMicros: 1_000_000_000,
    exitMicros: 990_000_000,
    stopMicros: 102_000_000,
    stopLimitMicros: 102_500_000,
    openedAt: '2026-12-18T14:35:30Z',
    activeAt: '2026-12-18T14:35:35Z',
    closedAt: '2026-12-18T14:35:55Z',
  }
  const tape = {
    feed: 'iex' as const,
    feesMicros: 200_000,
    openingEquityMicros: 10_000_000_000,
    trips: [first, second],
    bars: [
      bar('NVDA', '2026-12-18', 14, 35, 90, 120), // Wide full minute bar must NEVER be used directly.
      bar('NVDA', '2026-12-18', 14, 40, 80, 140), // Extra bar outside held intervals is ignored.
    ],
    edges: [
      edge('NVDA', '2026-12-18', 14, 35, first.openedAt, 99.5, 101.2, 3),
      edge('NVDA', '2026-12-18', 14, 35, second.openedAt, null, null, 0),
    ],
  }
  const report = analyzeJevOpportunityCeiling(tape)
  // First LONG uses edge high 101.2 -> +12,000,000 gross (NOT bar high 120).
  // Second SHORT has empty edge -> falls back to actual exit 990,000,000 -> +10,000,000 gross (NOT bar low 90).
  expect(report.total.perfectExits.zeroCostGross).toEqual({
    trades: 2,
    shares: 20,
    grossMicros: 22_000_000,
    turnoverMicros: 4_002_000_000,
  })
  expect(report.total.coverage).toEqual({
    fullInteriorMinutes: 0,
    partialMinutes: 2,
    nonEmptyEdgeWindows: 1,
    emptyEdgeWindows: 1,
    edgePrints: 3,
    tripsUsingObservedExtremeExit: 1,
    tripsUsingActualExit: 1,
    tripsWithoutObservedExtrema: 1,
  })
  // Both trips had partial entry ramps (openedAt < activeAt).
  expect(report.total.partialFillLimits.partialEntryRampTrips).toBe(2)
  expect(report.total.partialFillLimits.partialEntryRampShares).toBe(20)
  expect(report.total.partialFillLimits.partialEntryRampActualGrossMicros).toBe(15_000_000)
  expect(report.total.partialFillLimits.partialEntryRampPerfectExitGrossMicros).toBe(22_000_000)
  expect(report.total.partialFillLimits.exitTailUnobservableInTapeSchema).toBe(true)
  expect(report.total.partialFillLimits.partialEntryRamps[0]).toMatchObject({
    symbol: 'NVDA',
    side: 'LONG',
    entryRampDurationNanos: 5_000_000_000,
    perfectExitSource: 'observed-extreme',
  })
})

test('identifies actual exit beating or matching observed protected extrema and tracks partial entry ramps', () => {
  const trip = {
    ...longTrip,
    entryMicros: 1_000_000_000,
    exitMicros: 1_050_000_000, // Actual exit 105 beats observed interior bar high 103
    openedAt: '2026-12-18T14:30:30Z',
    activeAt: '2026-12-18T14:31:00Z',
    closedAt: '2026-12-18T14:33:00Z',
  }
  const report = analyzeJevOpportunityCeiling({
    ...baseTape,
    trips: [trip],
    bars: [bar('INTC', '2026-12-18', 14, 31, 99, 102), bar('INTC', '2026-12-18', 14, 32, 100, 103)],
  })
  expect(report.total.perfectExits.zeroCostGross.grossMicros).toBe(50_000_000)
  expect(report.total.coverage.tripsUsingActualExit).toBe(1)
  expect(report.total.coverage.tripsWithoutObservedExtrema).toBe(0)
  expect(report.total.partialFillLimits.tripsActualExitBeatOrMatchedObservedExtreme).toBe(1)
  expect(report.total.partialFillLimits.partialEntryRamps).toHaveLength(1)
  expect(report.total.partialFillLimits.partialEntryRamps[0]?.entryRampDurationNanos).toBe(30_000_000_000)
})

test('separates multi-session single tape fee attribution and supports exact per-session multi-tape input', () => {
  const day1Trip = {
    ...longTrip,
    openedAt: '2026-12-17T14:31:00Z',
    activeAt: '2026-12-17T14:31:00Z',
    closedAt: '2026-12-17T14:32:00Z',
  }
  const day2Trip = {
    ...shortTrip,
    openedAt: '2026-12-18T14:35:00Z',
    activeAt: '2026-12-18T14:35:00Z',
    closedAt: '2026-12-18T14:36:00Z',
  }
  const day1Bar = bar('INTC', '2026-12-17', 14, 31, 99, 102)
  const day2Bar = bar('NVDA', '2026-12-18', 14, 35, 98, 103)

  const combined = analyzeJevOpportunityCeiling({
    feed: 'sip',
    feesMicros: 1_500_000,
    openingEquityMicros: 10_000_000_000,
    trips: [day1Trip, day2Trip],
    bars: [day1Bar, day2Bar],
  })
  expect(combined.sessionCount).toBe(2)
  expect(combined.sessions[0]?.postedFeesAttribution).toBe('tape-total-only')
  expect(combined.sessions[0]?.actual.afterFixedFees.fixedFeesMicros).toBeNull()
  expect(combined.sessions[0]?.actual.afterFixedFees.netMicros).toBeNull()
  expect(combined.sessions[0]?.actual.afterFixedFeesPlus1Bp.grossMinusStressMicros).toBe(9_799_000)
  expect(combined.sessions[1]?.postedFeesAttribution).toBe('tape-total-only')
  expect(combined.sessions[1]?.actual.afterFixedFeesPlus2Bp.netMicros).toBeNull()
  expect(combined.total.postedFeesAttribution).toBe('exact')
  expect(combined.total.actual.afterFixedFees.fixedFeesMicros).toBe(1_500_000)
  expect(combined.total.actual.afterFixedFees.netMicros).toBe(-6_500_000)

  const day1Tape = {
    feed: 'sip',
    feesMicros: 900_000,
    openingEquityMicros: 10_000_000_000,
    trips: [day1Trip],
    bars: [day1Bar],
  }
  const day2Tape = {
    feed: 'sip',
    feesMicros: 600_000,
    openingEquityMicros: 10_000_000_000,
    trips: [day2Trip],
    bars: [day2Bar],
  }
  // Pass unsorted to confirm chronological ordering.
  const multi = analyzeJevOpportunityCeilingTapes([day2Tape, day1Tape])
  expect(multi.tapeCount).toBe(2)
  expect(multi.sessions.map((s) => s.sessionDate)).toEqual(['2026-12-17', '2026-12-18'])
  expect(multi.sessions[0]?.postedFeesAttribution).toBe('exact')
  expect(multi.sessions[0]?.actual.afterFixedFees.fixedFeesMicros).toBe(900_000)
  expect(multi.sessions[0]?.actual.afterFixedFees.netMicros).toBe(9_100_000)
  expect(multi.sessions[1]?.postedFeesAttribution).toBe('exact')
  expect(multi.sessions[1]?.actual.afterFixedFees.fixedFeesMicros).toBe(600_000)
  expect(multi.sessions[1]?.actual.afterFixedFees.netMicros).toBe(-15_600_000)
  expect(multi.total.actual.afterFixedFees.fixedFeesMicros).toBe(1_500_000)
  expect(multi.total.actual.afterFixedFees.netMicros).toBe(-6_500_000)
})

test('fails closed on missing coverage, partial-minute anomalies, duplicate evidence, and invalid multi-tape inputs', () => {
  const partialTrip = {
    ...shortTrip,
    activeAt: '2026-12-18T14:35:10Z',
    closedAt: '2026-12-18T14:35:50Z',
  }
  const validEdge = edge('NVDA', '2026-12-18', 14, 35, partialTrip.openedAt, 100, 101, 2)

  // Omitted edges when partial minute exists.
  expect(() =>
    analyzeJevOpportunityCeiling({
      ...baseTape,
      trips: [partialTrip],
      bars: [bar('NVDA', '2026-12-18', 14, 35, 99, 102)],
    }),
  ).toThrow()
  // Missing full interior minute bar.
  expect(() =>
    analyzeJevOpportunityCeiling({
      ...baseTape,
      bars: baseTape.bars.filter((b) => b.at !== '2026-12-18T14:32:00Z'),
    }),
  ).toThrow()
  // Missing containing minute bar for non-empty or empty edge.
  expect(() =>
    analyzeJevOpportunityCeiling({ ...baseTape, trips: [partialTrip], bars: [], edges: [validEdge] }),
  ).toThrow()
  expect(() =>
    analyzeJevOpportunityCeiling({
      ...baseTape,
      trips: [partialTrip],
      bars: [],
      edges: [{ ...validEdge, low: null, high: null, prints: 0 }],
    }),
  ).toThrow()
  // Partial edge outside containing bar.
  expect(() =>
    analyzeJevOpportunityCeiling({
      ...baseTape,
      trips: [partialTrip],
      bars: [bar('NVDA', '2026-12-18', 14, 35, 100, 102)],
      edges: [{ ...validEdge, low: 99.9 }],
    }),
  ).toThrow()
  expect(() =>
    analyzeJevOpportunityCeiling({
      ...baseTape,
      trips: [partialTrip],
      bars: [bar('NVDA', '2026-12-18', 14, 35, 100, 102)],
      edges: [{ ...validEdge, high: 102.1 }],
    }),
  ).toThrow()
  // Invalid bar/edge anomalies.
  for (const invalid of [
    { bars: [bar('NVDA', '2026-12-18', 14, 35, 102, 100)], trips: [partialTrip], edges: [validEdge] },
    {
      bars: [
        bar('NVDA', '2026-12-18', 14, 35, 99, 102),
        { ...bar('NVDA', '2026-12-18', 14, 35, 99, 102), at: '2026-12-18T14:35:00.000Z' },
      ],
      trips: [partialTrip],
      edges: [validEdge],
    },
    {
      bars: [{ ...bar('NVDA', '2026-12-18', 14, 35, 99, 102), at: '2026-12-18T14:35:01Z' }],
      trips: [partialTrip],
      edges: [validEdge],
    },
    {
      bars: [bar('NVDA', '2026-12-18', 14, 35, 99.1234567, 102)],
      trips: [partialTrip],
      edges: [validEdge],
    },
    {
      bars: [bar('NVDA', '2026-12-18', 14, 35, 99, 102)],
      trips: [partialTrip],
      edges: [validEdge, validEdge],
    },
    {
      bars: [bar('NVDA', '2026-12-18', 14, 35, 99, 102)],
      trips: [partialTrip],
      edges: [validEdge, edge('AAPL', '2026-12-18', 14, 35, partialTrip.openedAt, 100, 101, 1)],
    },
    {
      bars: [bar('NVDA', '2026-12-18', 14, 35, 99, 102)],
      trips: [partialTrip],
      edges: [{ ...validEdge, prints: 0 }],
    },
    {
      bars: [bar('NVDA', '2026-12-18', 14, 35, 99, 102)],
      trips: [partialTrip],
      edges: [{ ...validEdge, low: 101.5, high: 100.5 }],
    },
    { trips: [longTrip, longTrip] },
    { trips: [{ ...longTrip, openedAt: '2026-12-17T23:59:00Z' }] },
    { trips: [{ ...longTrip, activeAt: longTrip.closedAt }] },
    { trips: [{ ...longTrip, openedAt: '2026-12-18T14:31:01Z' }] },
    { trips: [{ ...shortTrip, stopMicros: 99_000_000 }] },
    { extraProperty: true },
  ]) {
    expect(() => analyzeJevOpportunityCeiling({ ...baseTape, ...invalid })).toThrow()
  }

  // Exact minute-aligned tape allows edges: [] as well as omitted edges.
  expect(analyzeJevOpportunityCeiling({ ...baseTape, edges: [] }).total.coverage.partialMinutes).toBe(0)

  // Multi-tape rejections: empty, mixed feeds, duplicate session dates.
  expect(() => analyzeJevOpportunityCeilingTapes([])).toThrow()
  expect(() => analyzeJevOpportunityCeilingTapes([baseTape, { ...baseTape, feed: 'iex' }])).toThrow()
  expect(() => analyzeJevOpportunityCeilingTapes([baseTape, baseTape])).toThrow()
})

test('CLI supports --help, single tape, multi-tape, and rejects invalid arguments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-opportunity-ceiling-'))
  try {
    const help = Bun.spawnSync(['bun', cliPath, '--help'])
    expect(help.exitCode).toBe(0)
    expect(help.stdout.toString('utf8')).toContain('Hindsight feasibility diagnostic ONLY')

    const day1Path = join(dir, 'day1.json')
    const day2Path = join(dir, 'day2.json')
    const day1Tape = {
      feed: 'sip',
      feesMicros: 400_000,
      openingEquityMicros: 10_000_000_000,
      trips: [
        {
          ...longTrip,
          openedAt: '2026-12-17T14:31:00Z',
          activeAt: '2026-12-17T14:31:00Z',
          closedAt: '2026-12-17T14:32:00Z',
        },
      ],
      bars: [bar('INTC', '2026-12-17', 14, 31, 99, 102)],
    }
    const day2Tape = {
      feed: 'sip',
      feesMicros: 600_000,
      openingEquityMicros: 10_000_000_000,
      trips: [
        {
          ...shortTrip,
          openedAt: '2026-12-18T14:35:00Z',
          activeAt: '2026-12-18T14:35:00Z',
          closedAt: '2026-12-18T14:36:00Z',
        },
      ],
      bars: [bar('NVDA', '2026-12-18', 14, 35, 98, 103)],
    }
    writeFileSync(day1Path, JSON.stringify(day1Tape))
    writeFileSync(day2Path, JSON.stringify(day2Tape))

    const single = Bun.spawnSync(['bun', cliPath, day1Path])
    expect(single.exitCode).toBe(0)
    const singleJson = JSON.parse(single.stdout.toString('utf8')) as Record<string, unknown>
    expect(typeof singleJson['inputSha256']).toBe('string')
    expect(singleJson['tradableEvidence']).toBe(false)

    const multi = Bun.spawnSync(['bun', cliPath, day1Path, day2Path])
    expect(multi.exitCode).toBe(0)
    const multiJson = JSON.parse(multi.stdout.toString('utf8')) as Record<string, unknown>
    expect(Array.isArray(multiJson['inputSha256s'])).toBe(true)
    expect(multiJson['sessionCount']).toBe(2)

    expect(Bun.spawnSync(['bun', cliPath]).exitCode).not.toBe(0)
    expect(Bun.spawnSync(['bun', cliPath, '--unknown']).exitCode).not.toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
