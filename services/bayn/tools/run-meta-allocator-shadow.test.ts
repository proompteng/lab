import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const run = (...args: string[]) =>
  Bun.spawnSync([process.execPath, join(import.meta.dir, 'run-meta-allocator-shadow.ts'), ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 10_000,
  })

const withReplayFile = <T>(json: string, use: (path: string) => T): T => {
  const directory = mkdtempSync(join(tmpdir(), 'bayn-shadow-replay-'))
  try {
    const path = join(directory, 'sessions.json')
    writeFileSync(path, json)
    return use(path)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const sleeves = [
  { sleeveId: 'B0', ownedSymbols: ['SPY'], maxWeightMicros: '250000' },
  { sleeveId: 'Intraday B1', ownedSymbols: ['SMH'], maxWeightMicros: '500000' },
]
const observe = (b0: string, b1: string) =>
  sleeves.map(({ sleeveId }, index) => ({
    sleeveId,
    manifestGen: 0,
    returnMicros: index === 0 ? b0 : b1,
    decayDiffMicros: '0',
    hasPendingExposure: false,
  }))
const replay = {
  schemaVersion: 'bayn.shadow-compounding-replay.v1',
  config: {
    initialWealthMicros: '100000000',
    initialPeakMicros: '100000000',
    maxDrawdownMicros: '100000',
    maxStepLossMicros: '50000',
    maxLeverageMicros: '1000000',
    maxStepCostMicros: '0',
    aggregateExperimentCapMicros: '50000',
    shadowMicroCapMicros: '20000',
    floorScoreMicros: '100000',
    learningRateMicros: '500000',
    decay: { returnBoundMicros: '50000', betMicros: '10000000', thresholdMultiplier: '2' },
    sleeves: sleeves.map((sleeve) => ({ ...sleeve, manifestGen: 0, initialScoreMicros: '1000000' })),
  },
  sessions: [
    {
      sessionDate: '2026-11-02',
      actions: sleeves.flatMap(({ sleeveId }) => [
        { _tag: 'ApplyEvidence', sleeveId, evidenceGen: 0 },
        { _tag: 'QualifyPaper', sleeveId },
        { _tag: 'PromoteShadow', sleeveId, killEpoch: 0 },
      ]),
      observations: observe('40000', '0'),
      marketAvailable: true,
      realizedCostMicros: '0',
      carryReturnMicros: '10000',
    },
    {
      sessionDate: '2026-11-03',
      observations: observe('0', '20000'),
      marketAvailable: true,
      realizedCostMicros: '0',
      carryReturnMicros: '0',
    },
  ],
}

test('--demo emits reproducible advisory-only receipts with a paper candidate, micro allocation and decay', () => {
  const result = run('--demo')
  expect(result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
  const output = result.stdout.toString()
  expect(run('--demo').stdout.toString()).toBe(output)
  const report = JSON.parse(output)
  expect(report).toMatchObject({
    schemaVersion: 'bayn.shadow-compounding-report.v1',
    source: 'demo',
    grantsLiveCapitalAuthority: false,
  })
  expect(report.snapshots).toHaveLength(7)
  expect(report.snapshots[0]).toMatchObject({
    carrySymbol: 'SHY',
    grantsLiveCapitalAuthority: false,
    closingPlan: { cppiLeverageCeilingMicros: '1000000', residualCarryWeightMicros: '100000' },
  })
  expect(report.snapshots[0].sleeves[2]).toMatchObject({ sleeveId: 'Sleeve #3', lifecycle: 'PaperShadow' })
  expect(report.snapshots[3].closingPlan.experimentWeightMicros).toBe('25000')
  expect(report.snapshots[4].sleeves[1]).toMatchObject({
    sleeveId: 'Intraday B1',
    lifecycle: 'Retired',
    decayWealth: '2744000000',
    decayAlarm: true,
  })
  expect(report.snapshots[4].previousReceiptSha256).toBe(report.snapshots[3].sha256)
  for (const snapshot of report.snapshots) {
    expect(snapshot.grantsLiveCapitalAuthority).toBe(false)
    expect(snapshot.sha256).toMatch(/^[a-f0-9]{64}$/)
  }
})

test('--input replays B0 and Intraday B1 without a third sleeve and compares cumulative growth', () => {
  const result = withReplayFile(JSON.stringify(replay), (path) => run('--input', path))
  expect(result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
  const report = JSON.parse(result.stdout.toString())
  expect(report).toMatchObject({ source: 'input', grantsLiveCapitalAuthority: false })
  expect(report.snapshots).toHaveLength(2)
  expect(report.snapshots[0].openingPlan.sleeveWeights).toEqual([
    { sleeveId: 'B0', weightMicros: '250000' },
    { sleeveId: 'Intraday B1', weightMicros: '500000' },
  ])
  expect(report.snapshots[0].closingWealthMicros).toBe('101250000')
  expect(report.snapshots[1].closingWealthMicros).toBe('102262500')
  expect(report.cumulativeLogGrowth.advisory).toBeCloseTo(Math.log(1.0125 * 1.01), 12)
  expect(report.cumulativeLogGrowth.static5050).toBeCloseTo(Math.log(1.02 * 1.01), 12)
  expect(report.cumulativeLogGrowth.advisoryMinusStatic5050).toBeCloseTo(Math.log(1.0125 / 1.02), 12)
})

test('--input does not print a partial report on an invalid session or accept authority fields', () => {
  const invalidSession = { ...replay, sessions: [replay.sessions[0], replay.sessions[0]] }
  const invalid = withReplayFile(JSON.stringify(invalidSession), (path) => run('--input', path))
  expect(invalid.exitCode).toBe(1)
  expect(invalid.stdout.toString()).toBe('')
  expect(invalid.stderr.toString()).toContain('Session dates must advance strictly')

  const extra = withReplayFile(JSON.stringify({ ...replay, grantsLiveCapitalAuthority: true }), (path) =>
    run('--input', path),
  )
  expect(extra.exitCode).toBe(1)
  expect(extra.stdout.toString()).toBe('')
  expect(extra.stderr.toString()).toContain('Invalid bayn.shadow-compounding-replay.v1 JSON')
})

test('fails with a useful diagnostic for missing arguments or an unreadable file', () => {
  const usage = run('--input')
  expect(usage.exitCode).toBe(1)
  expect(usage.stdout.toString()).toBe('')
  expect(usage.stderr.toString()).toContain('--demo | --input <replay.json>')

  const missing = withReplayFile(JSON.stringify(replay), (path) => run('--input', join(path, 'absent')))
  expect(missing.exitCode).toBe(1)
  expect(missing.stdout.toString()).toBe('')
  expect(missing.stderr.toString()).toContain('Unable to read replay input file')
})
