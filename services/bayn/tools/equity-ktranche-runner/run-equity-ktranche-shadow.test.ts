import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { NodeFileSystem } from '@effect/platform-node'
import { Effect, ManagedRuntime, Result } from 'effect'

import { canonicalHashV1Result } from '@/src/hash'
import { EquityKTrancheProfile, equityKTrancheUniverse } from '@/src/strategy/equity-ktranche/policy'
import { Mode } from '@/tools/macro-canary-runner/contract'
import {
  type EquityKTrancheShadowInput,
  equityKTrancheShadowReceiptSchemaVersion,
  parseOptions,
  planEquityKTrancheShadow,
  runEquityKTrancheShadow,
  ShadowProfileFlag,
} from '@/tools/equity-ktranche-runner/run-equity-ktranche-shadow'

const seeded = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

const makeShadowInput = (
  seed: number,
  options?: { readonly includeMacroBeta?: boolean; readonly includeMarks?: boolean },
): EquityKTrancheShadowInput => {
  const rng = seeded(seed)
  const n = equityKTrancheUniverse.length
  const available = Array.from({ length: n }, (_, i) => i !== 99)
  const spyBeta = Array.from({ length: n }, (_, i) => (i === 99 ? null : 0.6 + 0.9 * rng()))
  const diagonalVol = Array.from({ length: n }, (_, i) => (i === 99 ? null : 0.16 + 0.22 * rng()))
  const returnHistory = Array.from({ length: 63 }, () =>
    Array.from({ length: n }, (_, i) => {
      const vol = (diagonalVol[i] ?? 0.2) / Math.sqrt(252)
      return (rng() - 0.5) * 2.5 * vol
    }),
  )
  const makeSeeds = (baseOffset: number) =>
    Array.from({ length: 5 }, (_, s) =>
      Array.from({ length: n }, (_, i) => Math.sin((i + 1) * (s + 1) + baseOffset) + (rng() - 0.5) * 0.4),
    )
  const xbrlQualityScores = Array.from({ length: n }, (_, i) => (i % 19 === 0 ? null : (rng() - 0.5) * 2.0))
  const macroBeta =
    options?.includeMacroBeta === false
      ? undefined
      : Array.from({ length: n }, (_, i) => (i === 99 ? null : -0.4 + 0.8 * rng()))
  const marksUsd =
    options?.includeMarks === true
      ? Array.from({ length: n }, (_, i) => (i === 99 ? null : 50 + Math.round(rng() * 25000) / 100))
      : undefined

  return {
    sessionDate: '2023-12-29',
    symbols: [...equityKTrancheUniverse],
    residualSeedScores: makeSeeds(1),
    tugSeedScores: makeSeeds(7),
    xbrlQualityScores,
    ...(marksUsd === undefined ? {} : { marksUsd }),
    risk: {
      available,
      spyBeta,
      ...(macroBeta === undefined ? {} : { macroBeta }),
      returnHistory,
      diagonalVol,
    },
  }
}

describe('equity-ktranche OBSERVE-only shadow planner CLI', () => {
  test('parses valid shadow flags and fails closed on non-shadow mode, bad budgets, or duplicate flags', () => {
    const parsed = Result.getOrThrow(
      parseOptions([
        '--input',
        '/tmp/in.json',
        '--output',
        '/tmp/out.json',
        '--profile',
        'ALPHA-58',
        '--capital-budget-usd',
        '10000',
      ]),
    )
    expect(parsed).toEqual({
      mode: Mode.Shadow,
      profile: ShadowProfileFlag.Alpha58,
      input: '/tmp/in.json',
      output: '/tmp/out.json',
      capitalBudgetCents: 1_000_000,
      requireSteadyK4: false,
    })

    const withReceiptsDir = Result.getOrThrow(
      parseOptions([
        '--input',
        '/tmp/in.json',
        '--output',
        '/tmp/out.json',
        '--prior-receipts-dir',
        '/tmp/receipts',
        '--require-steady-k4',
      ]),
    )
    expect(withReceiptsDir.priorReceiptsDir).toBe('/tmp/receipts')
    expect(withReceiptsDir.requireSteadyK4).toBe(true)

    expect(
      Result.isFailure(
        parseOptions(['--mode', 'paper-submit', '--input', '/tmp/in.json', '--output', '/tmp/out.json']),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(parseOptions(['--mode', 'live', '--input', '/tmp/in.json', '--output', '/tmp/out.json'])),
    ).toBe(true)
    expect(
      Result.isFailure(parseOptions(['--profile', 'ALPHA-99', '--input', '/tmp/in.json', '--output', '/tmp/out.json'])),
    ).toBe(true)
    expect(
      Result.isFailure(
        parseOptions(['--input', '/tmp/in.json', '--output', '/tmp/out.json', '--capital-budget-usd', '200000']),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        parseOptions(['--input', '/tmp/in.json', '--input', '/tmp/in2.json', '--output', '/tmp/out.json']),
      ),
    ).toBe(true)
  })

  test('produces SHA-256-sealed OBSERVE shadow receipts for both ALPHA-58 and ALPHA-50 with optional marks', () => {
    const input = makeShadowInput(42, { includeMacroBeta: true, includeMarks: true })
    const timestamp = '2023-12-29T21:20:00.000Z'

    const alpha58 = Result.getOrThrow(
      planEquityKTrancheShadow(input, { profile: ShadowProfileFlag.Alpha58, capitalBudgetCents: 250_000 }, timestamp),
    )
    expect(alpha58.schemaVersion).toBe(equityKTrancheShadowReceiptSchemaVersion)
    expect(alpha58.mode).toBe(Mode.Shadow)
    expect(alpha58.authority).toBe('OBSERVE')
    expect(alpha58.zeroCrypto).toBe(true)
    expect(alpha58.sealedHoldoutLooks).toBe(0)
    expect(alpha58.experimentId).toBe('ALPHA-58')
    expect(alpha58.profile).toBe(EquityKTrancheProfile.ResTugXbrlMacroOrthogonalK4)
    expect(alpha58.trancheState).toBe('WARMUP')
    expect(alpha58.priorTrancheCount).toBe(0)
    expect(alpha58.targetTrancheCount).toBe(4)
    expect(alpha58.longCount).toBeGreaterThan(20)
    expect(alpha58.shortCount).toBeGreaterThan(20)
    expect(BigInt(alpha58.grossNotionalMicros)).toBeGreaterThan(2_490_000_000n)
    expect(BigInt(alpha58.grossNotionalMicros)).toBeLessThanOrEqual(2_500_000_100n)
    expect(alpha58.audit.maxSectorNet).toBeLessThanOrEqual(0.15)
    expect(alpha58.audit.macroBetaResidual).toBeLessThan(1e-10)
    expect(alpha58.targets.every((leg) => leg.markUsd !== undefined && leg.targetShares !== undefined)).toBe(true)

    const { planSha256, mode: _mode, timestamp: _ts, ...material } = alpha58
    expect(Result.getOrThrow(canonicalHashV1Result(material))).toBe(planSha256)

    const alpha50Input = makeShadowInput(42, { includeMacroBeta: false, includeMarks: false })
    const alpha50 = Result.getOrThrow(
      planEquityKTrancheShadow(
        alpha50Input,
        { profile: ShadowProfileFlag.Alpha50, capitalBudgetCents: 250_000 },
        timestamp,
      ),
    )
    expect(alpha50.experimentId).toBe('ALPHA-50')
    expect(alpha50.profile).toBe(EquityKTrancheProfile.ResTugXbrlK4)
    expect(alpha50.policyHash).not.toBe(alpha58.policyHash)
    expect(alpha50.audit.maxSectorNet).toBeLessThan(1e-12)
  })

  test('fails closed on missing ALPHA-58 macroBeta, crypto symbols, or invalid markUsd', () => {
    const noMacro = makeShadowInput(7, { includeMacroBeta: false })
    expect(
      Result.isFailure(
        planEquityKTrancheShadow(
          noMacro,
          { profile: ShadowProfileFlag.Alpha58, capitalBudgetCents: 250_000 },
          '2023-12-29T21:20:00.000Z',
        ),
      ),
    ).toBe(true)

    const withCrypto = makeShadowInput(7, { includeMacroBeta: true })
    const badSymbols = [...withCrypto.symbols]
    badSymbols[0] = 'BTC/USD'
    expect(
      Result.isFailure(
        planEquityKTrancheShadow(
          { ...withCrypto, symbols: badSymbols },
          { profile: ShadowProfileFlag.Alpha58, capitalBudgetCents: 250_000 },
          '2023-12-29T21:20:00.000Z',
        ),
      ),
    ).toBe(true)

    const badMarkInput = makeShadowInput(7, { includeMacroBeta: true, includeMarks: true })
    const badMarks = [...(badMarkInput.marksUsd ?? [])]
    badMarks[0] = -10
    expect(
      Result.isFailure(
        planEquityKTrancheShadow(
          { ...badMarkInput, marksUsd: badMarks },
          { profile: ShadowProfileFlag.Alpha58, capitalBudgetCents: 250_000 },
          '2023-12-29T21:20:00.000Z',
        ),
      ),
    ).toBe(true)
  })

  test('writes a 0o600 canonical JSON receipt end-to-end and refuses to overwrite existing files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bayn-ktranche-shadow-'))
    const runtime = ManagedRuntime.make(NodeFileSystem.layer)
    try {
      const inputPath = join(dir, 'context.json')
      const outputPath = join(dir, 'receipt.json')
      await Bun.write(inputPath, JSON.stringify(makeShadowInput(99, { includeMacroBeta: true })))

      const receipt = await runtime.runPromise(
        runEquityKTrancheShadow([
          '--mode',
          'shadow',
          '--profile',
          'ALPHA-58',
          '--input',
          inputPath,
          '--output',
          outputPath,
          '--capital-budget-usd',
          '5000',
        ]),
      )
      expect(receipt.experimentId).toBe('ALPHA-58')
      expect(statSync(outputPath).mode & 0o777).toBe(0o600)
      const persisted = JSON.parse(readFileSync(outputPath, 'utf8')) as { readonly planSha256: string }
      expect(persisted.planSha256).toBe(receipt.planSha256)

      const second = await runtime.runPromise(
        runEquityKTrancheShadow(['--input', inputPath, '--output', outputPath]).pipe(Effect.result),
      )
      expect(Result.isFailure(second)).toBe(true)
    } finally {
      await runtime.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('chains immutable SHA-256 receipts from WARMUP -> STEADY_K4 and fails closed on tampering, drift, or replay', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bayn-ktranche-chain-'))
    const receiptsDir = join(dir, 'receipts')
    mkdirSync(receiptsDir, { mode: 0o700 })
    const runtime = ManagedRuntime.make(NodeFileSystem.layer)
    try {
      const dates = ['2023-08-01', '2023-09-01', '2023-10-02', '2023-11-01', '2023-12-01']

      // Session 1 fails closed if --require-steady-k4 is enabled during warmup
      const s1Input = join(dir, 's1.json')
      await Bun.write(
        s1Input,
        JSON.stringify({ ...makeShadowInput(10, { includeMacroBeta: true }), sessionDate: dates[0] }),
      )
      const blockedOut = join(receiptsDir, `${dates[0]}.json`)
      const blockedWarmup = await runtime.runPromise(
        runEquityKTrancheShadow([
          '--input',
          s1Input,
          '--output',
          blockedOut,
          '--prior-receipts-dir',
          receiptsDir,
          '--require-steady-k4',
        ]).pipe(Effect.result),
      )
      expect(Result.isFailure(blockedWarmup)).toBe(true)
      expect(existsSync(blockedOut)).toBe(false)

      // Mixed owners rejected even when --prior-receipts-dir is initially empty
      const mixedInput = join(dir, 'mixed.json')
      const zeroTranche = Array.from({ length: equityKTrancheUniverse.length }, () => 0)
      await Bun.write(
        mixedInput,
        JSON.stringify({
          ...makeShadowInput(777, { includeMacroBeta: true }),
          sessionDate: dates[0],
          priorSamePhaseTranches: [zeroTranche],
        }),
      )
      const mixedOut = join(dir, 'mixed-out.json')
      const mixedResult = await runtime.runPromise(
        runEquityKTrancheShadow([
          '--input',
          mixedInput,
          '--output',
          mixedOut,
          '--prior-receipts-dir',
          receiptsDir,
        ]).pipe(Effect.result),
      )
      expect(Result.isFailure(mixedResult)).toBe(true)
      expect(existsSync(mixedOut)).toBe(false)

      // Missing --prior-receipts-dir fails closed instead of silently resetting to K1
      const missingDirOut = join(dir, 'missing-dir-out.json')
      const missingDirResult = await runtime.runPromise(
        runEquityKTrancheShadow([
          '--input',
          s1Input,
          '--output',
          missingDirOut,
          '--prior-receipts-dir',
          join(dir, 'does-not-exist'),
        ]).pipe(Effect.result),
      )
      expect(Result.isFailure(missingDirResult)).toBe(true)
      expect(existsSync(missingDirOut)).toBe(false)

      // Sessions 1..3 warm up (1, 2, 3 active tranches), Session 4 reaches STEADY_K4 (4), Session 5 slides last 3 prior
      for (let idx = 0; idx < dates.length; idx += 1) {
        const inputPath = join(dir, `in-${idx}.json`)
        const outputPath = join(receiptsDir, `${dates[idx]}.json`)
        await Bun.write(
          inputPath,
          JSON.stringify({ ...makeShadowInput(100 + idx, { includeMacroBeta: true }), sessionDate: dates[idx] }),
        )
        const args = ['--input', inputPath, '--output', outputPath, '--prior-receipts-dir', receiptsDir]
        if (idx >= 3) args.push('--require-steady-k4')
        const receipt = await runtime.runPromise(runEquityKTrancheShadow(args))
        const expectedPrior = Math.min(idx, 3)
        expect(receipt.priorTrancheCount).toBe(expectedPrior)
        expect(receipt.audit.trancheCount).toBe(expectedPrior + 1)
        expect(receipt.targetTrancheCount).toBe(4)
        expect(receipt.trancheState).toBe(idx >= 3 ? 'STEADY_K4' : 'WARMUP')
        expect(statSync(outputPath).mode & 0o777).toBe(0o600)
      }

      // Duplicate / non-monotonic sessionDate fails closed
      const replayInput = join(dir, 'replay.json')
      await Bun.write(
        replayInput,
        JSON.stringify({ ...makeShadowInput(999, { includeMacroBeta: true }), sessionDate: dates[4] }),
      )
      const replayResult = await runtime.runPromise(
        runEquityKTrancheShadow([
          '--input',
          replayInput,
          '--output',
          join(dir, 'replay-out.json'),
          '--prior-receipts-dir',
          receiptsDir,
        ]).pipe(Effect.result),
      )
      expect(Result.isFailure(replayResult)).toBe(true)

      // Profile drift against ALPHA-58 prior receipts fails closed
      const driftInput = join(dir, 'drift.json')
      await Bun.write(
        driftInput,
        JSON.stringify({ ...makeShadowInput(500, { includeMacroBeta: true }), sessionDate: '2023-12-29' }),
      )
      const driftResult = await runtime.runPromise(
        runEquityKTrancheShadow([
          '--profile',
          'ALPHA-50',
          '--input',
          driftInput,
          '--output',
          join(dir, 'drift-out.json'),
          '--prior-receipts-dir',
          receiptsDir,
        ]).pipe(Effect.result),
      )
      expect(Result.isFailure(driftResult)).toBe(true)

      // Tampering with a prior receipt breaks canonical planSha256 verification and fails closed
      const tamperedPath = join(receiptsDir, `${dates[4]}.json`)
      const original = JSON.parse(readFileSync(tamperedPath, 'utf8')) as { currentTranche: number[] }
      original.currentTranche[0] = (original.currentTranche[0] ?? 0) + 0.01
      await Bun.write(tamperedPath, JSON.stringify(original))
      const tamperResult = await runtime.runPromise(
        runEquityKTrancheShadow([
          '--input',
          driftInput,
          '--output',
          join(dir, 'tamper-out.json'),
          '--prior-receipts-dir',
          receiptsDir,
        ]).pipe(Effect.result),
      )
      expect(Result.isFailure(tamperResult)).toBe(true)
    } finally {
      await runtime.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
