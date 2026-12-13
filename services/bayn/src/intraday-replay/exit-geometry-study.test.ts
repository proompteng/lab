import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Result } from 'effect'

import { canonicalHashV1Result, canonicalJsonV1Result } from '../hash'
import {
  jevProfitabilityPolicyPresets,
  v44IncumbentPolicy,
  v45CandidateHold45Breakeven30Policy,
  v45CandidateHold60SymmetricBreakeven30Policy,
} from '../jev/profitability-policy'
import {
  evaluateExitGeometryStudy,
  exitGeometryStudyInputVersion,
  simulateEpisodeExit,
  type ExitGeometryEpisode,
} from './exit-geometry-study'

type Candle = readonly [open: number, high: number, low: number, close: number]

const minute = (date: string, index: number) =>
  new Date(Date.parse(`${date}T15:00:00.000Z`) + index * 60_000).toISOString()
const sessionDate = '2026-12-07'
const entry = 100_000_000
const mark = (close = entry): Candle => [entry, Math.max(entry, close), Math.min(entry, close), close]
const hold45 = v45CandidateHold45Breakeven30Policy
const targetLong: Candle = [entry, 101_100_000, 99_900_000, 101_000_000]
const targetShort: Candle = [entry, 100_100_000, 98_900_000, 99_000_000]

const episode = (path: readonly Candle[], overrides: Partial<ExitGeometryEpisode> = {}): ExitGeometryEpisode => {
  const date = overrides.sessionDate ?? sessionDate
  const short = overrides.side === 'SHORT'
  return {
    id: `${date}-${short ? 'short' : 'long'}`,
    sessionDate: date,
    symbol: 'AAPL',
    side: 'LONG',
    setup: short ? 'RESISTANCE_REJECTION' : 'BASE_BREAKOUT',
    entryAt: minute(date, 0),
    flattenAt: minute(date, 80),
    entryPriceMicros: String(entry),
    initialStopMicros: short ? '101000000' : '99000000',
    targetPriceMicros: short ? '99000000' : '101000000',
    quantityAtoms: '2000000000',
    modeledRewardMicros: '80000',
    modeledRiskMicros: '100000',
    regulatoryFeesMicros: '123456',
    bars: path.map(([open, high, low, close], index) => ({
      startAt: minute(date, index),
      openMicros: String(open),
      highMicros: String(high),
      lowMicros: String(low),
      closeMicros: String(close),
    })),
    ...overrides,
  }
}

const bundle = (episodes: readonly ExitGeometryEpisode[]) => ({
  schemaVersion: exitGeometryStudyInputVersion,
  episodes,
})

describe('one-minute exit geometry', () => {
  test('a bar that reaches +35 bps and the original stop cannot execute the new stop', () => {
    const long = episode([[entry, 100_350_000, 98_990_000, 100_050_000]])
    const short = episode([[entry, 101_010_000, 99_650_000, 99_950_000]], { side: 'SHORT' })
    expect(simulateEpisodeExit(long, hold45)).toMatchObject({ reason: 'STOP', exitPriceMicros: 99_000_000n })
    expect(simulateEpisodeExit(short, hold45)).toMatchObject({ reason: 'STOP', exitPriceMicros: 101_000_000n })
  })

  test('a completed favorable bar activates breakeven on the next bar, long and short', () => {
    const long = episode([
      [entry, 100_350_000, 99_500_000, 100_100_000],
      [100_100_000, 100_200_000, 99_900_000, 100_010_000],
    ])
    const short = episode(
      [
        [entry, 100_500_000, 99_650_000, 99_900_000],
        [99_900_000, 100_100_000, 99_800_000, 99_990_000],
      ],
      { side: 'SHORT' },
    )
    for (const input of [long, short]) {
      expect(simulateEpisodeExit(input, hold45)).toMatchObject({
        reason: 'STOP',
        exitBarStartAt: minute(sessionDate, 1),
        exitPriceMicros: 100_000_000n,
        grossPnlMicros: 0n,
        netPnlMicros: -123_456n,
      })
    }
  })

  test('the peak trail also waits until the next bar', () => {
    const policy = {
      ...v44IncumbentPolicy,
      trailingStop: {
        mode: 'peak_favorable',
        activateFavorableBps: 40,
        trailDistanceBps: 15,
      },
    } as const
    const trailingLong = episode([
      [entry, 100_456_789, 99_900_000, 100_400_000],
      [100_400_000, 100_410_000, 100_200_000, 100_350_000],
    ])
    expect(simulateEpisodeExit(trailingLong, policy)).toMatchObject({
      reason: 'STOP',
      exitBarStartAt: minute(sessionDate, 1),
      exitPriceMicros: 100_300_000n,
    })
  })

  test('an adverse gap through a ratcheted stop can still lose money', () => {
    const long = episode([
      [entry, 100_350_000, 99_500_000, 100_100_000],
      [99_750_000, 100_200_000, 99_700_000, 100_010_000],
    ])
    expect(simulateEpisodeExit(long, hold45)).toMatchObject({
      reason: 'STOP',
      activeStopMicros: 100_000_000n,
      exitPriceMicros: 99_750_000n,
      netPnlMicros: -623_456n,
    })
  })

  test('pessimistically checks stop before target and prices an adverse gap at the open', () => {
    const ambiguousLong = episode([[98_500_000, 102_000_000, 98_000_000, entry]])
    const ambiguousShort = episode([[101_500_000, 102_000_000, 98_000_000, entry]], { side: 'SHORT' })
    expect(simulateEpisodeExit(ambiguousLong, hold45)).toMatchObject({ reason: 'STOP', exitPriceMicros: 98_500_000n })
    expect(simulateEpisodeExit(ambiguousShort, hold45)).toMatchObject({ reason: 'STOP', exitPriceMicros: 101_500_000n })
    expect(simulateEpisodeExit(episode([[101_500_000, 102_000_000, 101_200_000, 101_300_000]]), hold45)).toMatchObject({
      reason: 'TARGET',
      exitPriceMicros: 101_000_000n,
    })
  })

  test('holds the same entry and bracket for 15, 45 and 60 minutes', () => {
    const input = episode(
      Array.from({ length: 46 }, (_, index) => (index === 45 ? targetLong : mark(entry + (index + 1) * 1_000))),
    )
    expect(simulateEpisodeExit(input, v44IncumbentPolicy)).toMatchObject({
      reason: 'MAXIMUM_HOLD',
      exitBarStartAt: minute(sessionDate, 14),
      exitPriceMicros: 100_015_000n,
    })
    expect(simulateEpisodeExit(input, hold45)).toMatchObject({
      reason: 'MAXIMUM_HOLD',
      exitBarStartAt: minute(sessionDate, 44),
      exitPriceMicros: 100_045_000n,
    })
    expect(simulateEpisodeExit(input, v45CandidateHold60SymmetricBreakeven30Policy)).toMatchObject({
      reason: 'TARGET',
      exitBarStartAt: minute(sessionDate, 45),
      exitPriceMicros: 101_000_000n,
    })
  })

  test('protection remains active during the final bar and cannot extend past session flatten', () => {
    const flattenAt = minute(sessionDate, 1)
    expect(simulateEpisodeExit(episode([mark(100_020_000)], { flattenAt }), hold45)).toMatchObject({
      reason: 'SESSION_FLATTEN',
      exitPriceMicros: 100_020_000n,
    })
    expect(simulateEpisodeExit(episode([targetLong], { flattenAt }), hold45)).toMatchObject({ reason: 'TARGET' })
  })

  test('an off-minute fill cannot use the partial entry bar or any post-deadline OHLC', () => {
    const oneMinute = { ...v44IncumbentPolicy, maximumHoldingMinutes: 1 }
    const entryAt = `${sessionDate}T15:00:30.000Z`
    const input = episode([targetLong], { entryAt })
    expect(() => simulateEpisodeExit(input, oneMinute)).toThrow('consecutive full post-entry minutes')
    const bars = input.bars.map((bar) => ({ ...bar, startAt: minute(sessionDate, 1) }))
    expect(simulateEpisodeExit({ ...input, bars }, oneMinute)).toMatchObject({
      reason: 'MAXIMUM_HOLD',
      exitPriceMicros: 100_000_000n,
    })
  })

  test('rejects missing, duplicate, out-of-order and incoherent minute paths', () => {
    const input = episode([mark(), targetLong])
    expect(() => simulateEpisodeExit(episode([mark()]), hold45)).toThrow('missing minute coverage')
    for (const minuteIndex of [0, 2]) {
      const bars = input.bars.map((bar, index) =>
        index === 1 ? { ...bar, startAt: minute(sessionDate, minuteIndex) } : bar,
      )
      expect(() => simulateEpisodeExit({ ...input, bars }, hold45)).toThrow('consecutive full post-entry minutes')
    }
    expect(() => simulateEpisodeExit({ ...input, bars: [...input.bars].reverse() }, hold45)).toThrow(
      'consecutive full post-entry minutes',
    )
    expect(() => simulateEpisodeExit(episode([[entry, 99_500_000, 99_000_000, entry]]), hold45)).toThrow('invalid OHLC')
    expect(() => simulateEpisodeExit({ ...input, initialStopMicros: input.targetPriceMicros }, hold45)).toThrow(
      'must straddle',
    )
    expect(() => simulateEpisodeExit({ ...input, flattenAt: '2026-12-08T15:01:00.000Z' }, hold45)).toThrow(
      'New York session',
    )
  })

  test('moves only the exit price adversely and charges observed regulatory fees for both sides', () => {
    expect(simulateEpisodeExit(episode([targetLong]), hold45, 100)).toMatchObject({
      exitPriceMicros: 101_000_000n,
      slippedExitPriceMicros: 100_989_900n,
      grossPnlMicros: 2_000_000n,
      adverseSlippageMicros: 20_200n,
      regulatoryFeesMicros: 123_456n,
      netPnlMicros: 1_856_344n,
    })
    expect(simulateEpisodeExit(episode([targetShort], { side: 'SHORT' }), hold45, 100)).toMatchObject({
      exitPriceMicros: 99_000_000n,
      slippedExitPriceMicros: 99_009_900n,
      grossPnlMicros: 2_000_000n,
      adverseSlippageMicros: 19_800n,
      regulatoryFeesMicros: 123_456n,
      netPnlMicros: 1_856_744n,
    })
    expect(
      simulateEpisodeExit(
        episode([[entry, entry, 99_000_000, entry]], {
          quantityAtoms: '1',
          regulatoryFeesMicros: '0',
        }),
        hold45,
      ),
    ).toMatchObject({ netPnlMicros: -1n })
  })
})

describe('exit geometry study', () => {
  test('tiers are monotonic, and per-session totals only charge admitted episodes', () => {
    const report = evaluateExitGeometryStudy(
      bundle([
        episode([targetLong]),
        episode([targetShort], { side: 'SHORT', modeledRewardMicros: '24999' }),
        episode([targetShort], { id: 'breakdown', side: 'SHORT', setup: 'BASE_BREAKDOWN' }),
        episode([targetLong], { id: 'mid-band', modeledRewardMicros: '25000' }),
      ]),
    )
    expect(report.slippageTiers.map((tier) => tier.slippageHundredthsBps)).toEqual([0, 50, 100, 200])
    for (const policy of report.policies) {
      const rows = report.slippageTiers.flatMap((tier) => tier.policies.filter(({ id }) => id === policy.id))
      expect(rows).toHaveLength(4)
      const nets = rows.map((row) => BigInt(row.total.netPnlMicros))
      expect(nets).toEqual([...nets].sort((left, right) => (left > right ? -1 : left < right ? 1 : 0)))
    }
    const oneBps = report.slippageTiers.find((tier) => tier.slippageHundredthsBps === 100)
    const filtered = oneBps?.policies.find(({ id }) => id === jevProfitabilityPolicyPresets.hold45Filtered.id)
    expect(filtered).toMatchObject({
      total: {
        admittedEpisodes: 2,
        exclusionCounts: { SETUP_EXCLUDED: 1, RR_BAND_EXCLUDED: 1 },
        regulatoryFeesMicros: '246912',
        adverseSlippageMicros: '40000',
        netPnlMicros: '3713088',
      },
      bySession: [{ sessionDate, admittedEpisodes: 2, netPnlMicros: '3713088' }],
    })
  })

  test('LOSO scores untouched sessions and chronological walk-forward trains only on earlier days', () => {
    const dates = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10'] as const
    const days = [
      { date: dates[0], shortHold: 300, incumbent: 10 },
      { date: dates[1], shortHold: -50, incumbent: 20 },
      { date: dates[2], shortHold: -60, incumbent: 30 },
      { date: dates[3], shortHold: -70, incumbent: 40 },
    ]
    const episodes = days.map(({ date, shortHold, incumbent }) =>
      episode([mark(entry + shortHold), ...Array.from({ length: 13 }, () => mark()), mark(entry + incumbent)], {
        sessionDate: date,
        quantityAtoms: '1000000000',
        regulatoryFeesMicros: '0',
      }),
    )
    const [tier] = evaluateExitGeometryStudy({
      ...bundle(episodes),
      candidatePolicies: [{ id: 'hold-one', policy: { ...v44IncumbentPolicy, maximumHoldingMinutes: 1 } }],
      slippageHundredthsBps: [0],
    }).slippageTiers
    expect(tier?.leaveOneSessionOut.netPnl).toMatchObject({
      scoredFolds: 4,
      scoredFoldsNetPnlMicros: '-170',
      scoredFoldsIncumbentNetPnlMicros: '100',
      folds: [
        {
          sessionDate: dates[0],
          trainingSessionDates: dates.slice(1),
          selectedPolicyId: 'v44-incumbent',
          outOfSampleNetPnlMicros: '10',
        },
        {
          sessionDate: dates[1],
          trainingSessionDates: [dates[0], dates[2], dates[3]],
          selectedPolicyId: 'hold-one',
          trainingNetPnlMicros: '170',
          outOfSampleNetPnlMicros: '-50',
        },
        { sessionDate: dates[2], selectedPolicyId: 'hold-one', outOfSampleNetPnlMicros: '-60' },
        { sessionDate: dates[3], selectedPolicyId: 'hold-one', outOfSampleNetPnlMicros: '-70' },
      ],
    })
    expect(tier?.leaveOneSessionOut.sessionSharpe).toMatchObject({ scoredFolds: 4, scoredFoldsNetPnlMicros: '100' })
    expect(tier?.walkForward.netPnl).toMatchObject({
      scoredFolds: 3,
      scoredFoldsNetPnlMicros: '-180',
      scoredFoldsIncumbentNetPnlMicros: '90',
      folds: [
        { sessionDate: dates[0], trainingSessionDates: [], status: 'INSUFFICIENT_TRAINING_SESSIONS' },
        { sessionDate: dates[1], trainingSessionDates: dates.slice(0, 1), status: 'SCORED' },
        { sessionDate: dates[2], trainingSessionDates: dates.slice(0, 2), status: 'SCORED' },
        { sessionDate: dates[3], trainingSessionDates: dates.slice(0, 3), status: 'SCORED' },
      ],
    })
  })

  test('zero-variance Sharpe is unscored and exact net ties choose the incumbent', () => {
    const episodes = (['2026-12-07', '2026-12-08', '2026-12-09'] as const).map((date) =>
      episode([targetLong], { sessionDate: date }),
    )
    const [tier] = evaluateExitGeometryStudy(bundle(episodes)).slippageTiers
    expect(
      tier?.leaveOneSessionOut.netPnl.folds.map((fold) => fold.status === 'SCORED' && fold.selectedPolicyId),
    ).toEqual(episodes.map(() => 'v44-incumbent'))
    expect(tier?.leaveOneSessionOut.sessionSharpe).toMatchObject({ scoredFolds: 0, scoredFoldsNetPnlMicros: null })
    expect(tier?.leaveOneSessionOut.sessionSharpe.folds.map(({ status }) => status)).toEqual(
      episodes.map(() => 'UNDEFINED_TRAINING_SHARPE'),
    )
  })

  test('keeps a held-out session in which the selected policy admits no episodes', () => {
    const stopped = episode([[entry, 101_000_000, entry, entry]], { side: 'SHORT', setup: 'BASE_BREAKDOWN' })
    const heldOut = episode([targetShort], { side: 'SHORT', sessionDate: '2026-12-08', setup: 'BASE_BREAKDOWN' })
    const [tier] = evaluateExitGeometryStudy(bundle([stopped, heldOut])).slippageTiers
    expect(tier?.leaveOneSessionOut.netPnl).toMatchObject({
      scoredFolds: 2,
      folds: [
        { sessionDate, selectedPolicyId: 'v44-incumbent', outOfSampleNetPnlMicros: '-2123456' },
        {
          sessionDate: '2026-12-08',
          selectedPolicyId: jevProfitabilityPolicyPresets.hold45Filtered.id,
          trainingNetPnlMicros: '0',
          outOfSampleNetPnlMicros: '0',
        },
      ],
    })
  })

  test('canonical receipt is repeatable, order independent and bound to the input tape', () => {
    const long = episode([targetLong])
    const short = episode([targetShort], { side: 'SHORT', sessionDate: '2026-12-08' })
    const initial = evaluateExitGeometryStudy({ ...bundle([long, short]), slippageHundredthsBps: [0, 100] })
    const repeated = evaluateExitGeometryStudy({ ...bundle([short, long]), slippageHundredthsBps: [100, 0] })
    expect(repeated).toEqual(initial)
    const { receiptHash, ...material } = initial
    expect(receiptHash).toEqual(Result.getOrThrow(canonicalHashV1Result(material)))
    const changed = evaluateExitGeometryStudy({
      ...bundle([long, { ...short, bars: short.bars.map((bar) => ({ ...bar, closeMicros: '99000001' })) }]),
      slippageHundredthsBps: [0, 100],
    })
    expect(changed.slippageTiers).toEqual(initial.slippageTiers)
    expect(changed.inputHash).not.toEqual(initial.inputHash)
    expect(changed.receiptHash).not.toEqual(receiptHash)
  })

  test('rejects duplicate identities, invalid slippage, and absent or malformed economics', () => {
    const input = episode([targetLong])
    expect(() => evaluateExitGeometryStudy(bundle([input, input]))).toThrow('Duplicate episode ID')
    expect(() =>
      evaluateExitGeometryStudy({ ...bundle([input]), candidatePolicies: [{ id: 'v44-incumbent', policy: hold45 }] }),
    ).toThrow('Duplicate policy ID')
    expect(() => evaluateExitGeometryStudy({ ...bundle([input]), slippageHundredthsBps: [0, 0] })).toThrow(
      'Duplicate slippage tier',
    )
    for (const tier of [-1, 0.5, 1_000_000]) {
      expect(() => evaluateExitGeometryStudy({ ...bundle([input]), slippageHundredthsBps: [tier] })).toThrow()
    }
    const { regulatoryFeesMicros, ...withoutFees } = input
    expect(regulatoryFeesMicros).toEqual('123456')
    expect(() => evaluateExitGeometryStudy({ ...bundle([input]), episodes: [withoutFees] })).toThrow(
      'regulatoryFeesMicros',
    )
    expect(() => evaluateExitGeometryStudy(bundle([{ ...input, modeledRiskMicros: '0' }]))).toThrow('modeledRiskMicros')
  })
})

test('CLI replays JSON and JSONL to byte-identical canonical reports outside the checkout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bayn-exit-study-test-'))
  try {
    const inputs = [episode([targetLong]), episode([targetShort], { side: 'SHORT' })]
    const json = join(dir, 'input.json')
    const jsonl = join(dir, 'input.jsonl')
    const out = join(dir, 'report.json')
    writeFileSync(json, JSON.stringify(bundle(inputs)))
    writeFileSync(jsonl, `${inputs.map((value) => JSON.stringify(value)).join('\n')}\n`)
    const cli = fileURLToPath(new URL('../../tools/bayn-exit-geometry-study.ts', import.meta.url))
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, cli, ...args])
    const stdout = run(jsonl)
    expect(stdout.exitCode).toBe(0)
    const file = run(json, '--out', out)
    expect(file.exitCode).toBe(0)
    const expected = `${Result.getOrThrow(canonicalJsonV1Result(evaluateExitGeometryStudy(bundle(inputs))))}\n`
    expect(stdout.stdout.toString()).toEqual(expected)
    const readback = readFileSync(out, 'utf8')
    expect(readback).toEqual(expected)
    const stored: unknown = JSON.parse(readback)
    if (typeof stored !== 'object' || stored === null || !('receiptHash' in stored)) throw new Error('Missing receipt')
    const { receiptHash, ...material } = stored
    const digest = createHash('sha256')
      .update(Result.getOrThrow(canonicalJsonV1Result(material)))
      .digest('hex')
    expect(receiptHash).toEqual(digest)
    expect(run(json, '--out', out).exitCode).not.toBe(0)
    const inCheckout = run(cli)
    expect(inCheckout.exitCode).not.toBe(0)
    expect(inCheckout.stderr.toString()).toContain('outside the checkout')
    writeFileSync(jsonl, '{invalid json}\n')
    expect(run(jsonl).stderr.toString()).toContain('Invalid episode JSON on line 1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
