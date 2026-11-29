import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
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
    })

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
    expect(alpha58.longCount).toBeGreaterThan(20)
    expect(alpha58.shortCount).toBeGreaterThan(20)
    expect(BigInt(alpha58.grossNotionalMicros)).toBeGreaterThan(2_490_000_000n)
    expect(BigInt(alpha58.grossNotionalMicros)).toBeLessThanOrEqual(2_500_000_100n)
    expect(alpha58.audit.maxSectorNet).toBeLessThanOrEqual(0.15)
    expect(alpha58.audit.macroBetaResidual).toBeLessThan(1e-10)
    expect(alpha58.targets.every((leg) => leg.markUsd !== undefined && leg.targetShares !== undefined)).toBe(true)

    // Verify planSha256 reproduces canonically without the envelope timestamp/mode fields.
    const { planSha256, mode: _mode, timestamp: _ts, ...material } = alpha58
    expect(Result.getOrThrow(canonicalHashV1Result(material))).toBe(planSha256)

    // Verify ALPHA-50 works cleanly even without macroBeta.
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

      // Refuses overwrite (wx).
      const second = await runtime.runPromise(
        runEquityKTrancheShadow(['--input', inputPath, '--output', outputPath]).pipe(Effect.result),
      )
      expect(Result.isFailure(second)).toBe(true)
    } finally {
      await runtime.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
