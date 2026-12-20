import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { V55_JEV_MODEL, v55ProposalQuestionNames, v55SharedQuestionNames } from '@/src/jev/v55-single-stage-questions'
import {
  MAX_ALLOWED_CONFIRM_SPEND_USD,
  estimateV55RequestTokensAndCost,
  parseProbeCliArgs,
  runReanchorProbe,
  validateExecutionGuard,
  type HistoricalReceiptRecord,
  type ProbeFetchFn,
} from './jev116-reanchor-probe'

const fixtureReceipts: readonly HistoricalReceiptRecord[] = [
  {
    rid: 'a'.repeat(64),
    sym: 'MU',
    obs: '2026-12-18T15:25:00.000Z',
    proto: 'bayn.jev.protocol.v49',
    proposalId: '1'.repeat(64),
    setup: 'SUPPORT_RECOVERY',
    side: 'LONG',
    stop: 91.5,
    target: 93.8,
    max_entry: 92.4,
    min_entry: null,
    facts: { microstructureBuckets: { structureLocation: 'ABOVE' } },
  },
  {
    rid: 'b'.repeat(64),
    sym: 'NVDA',
    obs: '2026-12-18T16:10:00.000Z',
    proto: 'bayn.jev.protocol.v49',
    proposalId: '2'.repeat(64),
    setup: 'BASE_BREAKOUT',
    side: 'LONG',
    stop: 132.1,
    target: 135.4,
    max_entry: 133.2,
    min_entry: null,
    facts: { microstructureBuckets: { structureLocation: 'ABOVE' } },
  },
  {
    rid: 'c'.repeat(64),
    sym: 'MSFT',
    obs: '2026-12-18T20:52:03.263Z',
    proto: 'bayn.jev.protocol.v49',
    proposalId: '3'.repeat(64),
    setup: 'RESISTANCE_REJECTION',
    side: 'SHORT',
    stop: 452.82,
    target: 449.45,
    max_entry: null,
    min_entry: 450.95,
    facts: { microstructureBuckets: { structureLocation: 'BELOW' } },
  },
  {
    rid: 'd'.repeat(64),
    sym: 'INTC',
    obs: '2026-11-18T15:10:00.000Z',
    proto: 'bayn.jev.protocol.v41',
    proposalId: '4'.repeat(64),
    setup: 'BASE_BREAKDOWN',
    side: 'SHORT',
    stop: 24.5,
    target: 23.2,
    max_entry: null,
    min_entry: 24.0,
  },
]

test('defaults strictly to --dry-run and rejects conflicting flags', () => {
  const opts = parseProbeCliArgs(['--input', '/tmp/receipts.jsonl'])
  expect(opts.dryRun).toBe(true)
  expect(opts.execute).toBe(false)
  expect(opts.includeReversedChoice).toBe(true)
  expect(opts.limit).toBe(150)

  expect(() => parseProbeCliArgs(['--input', '/tmp/r.jsonl', '--dry-run', '--execute'])).toThrow()
})

test('execution guard hard-refuses live HTTP without --execute, --confirm-spend-usd <= 2.00, and TYPESAFE_API_KEY', () => {
  expect(
    Result.isSuccess(
      validateExecutionGuard({
        dryRun: true,
        execute: false,
        confirmSpendUsd: undefined,
        estimatedStandardCostUsd: 0.05,
        apiKey: undefined,
      }),
    ),
  ).toBe(true)

  // Missing --confirm-spend-usd
  expect(
    Result.isFailure(
      validateExecutionGuard({
        dryRun: false,
        execute: true,
        confirmSpendUsd: undefined,
        estimatedStandardCostUsd: 0.01,
        apiKey: 'ts_test_key',
      }),
    ),
  ).toBe(true)

  // Above hard ceiling $2.00
  expect(
    Result.isFailure(
      validateExecutionGuard({
        dryRun: false,
        execute: true,
        confirmSpendUsd: MAX_ALLOWED_CONFIRM_SPEND_USD + 0.01,
        estimatedStandardCostUsd: 0.01,
        apiKey: 'ts_test_key',
      }),
    ),
  ).toBe(true)

  // Estimated spend exceeds confirmed budget
  expect(
    Result.isFailure(
      validateExecutionGuard({
        dryRun: false,
        execute: true,
        confirmSpendUsd: 0.05,
        estimatedStandardCostUsd: 0.06,
        apiKey: 'ts_test_key',
      }),
    ),
  ).toBe(true)

  // Missing TYPESAFE_API_KEY
  expect(
    Result.isFailure(
      validateExecutionGuard({
        dryRun: false,
        execute: true,
        confirmSpendUsd: 1.0,
        estimatedStandardCostUsd: 0.05,
        apiKey: '',
      }),
    ),
  ).toBe(true)

  // Allowed only when all four checks pass
  const ok = validateExecutionGuard({
    dryRun: false,
    execute: true,
    confirmSpendUsd: 2.0,
    estimatedStandardCostUsd: 0.15,
    apiKey: 'ts_test_key',
  })
  expect(Result.isSuccess(ok)).toBe(true)
})

test('dry-run builds lint-clean v55 + reversed-Choice requests, computes exact promo/standard USD costs, and makes zero HTTP calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bayn-jev116-probe-'))
  try {
    const jsonlPath = join(dir, 'props.jsonl')
    const outPath = join(dir, 'report.json')
    writeFileSync(jsonlPath, fixtureReceipts.map((r) => JSON.stringify(r)).join('\n'))

    let fetchCalled = false
    const forbiddenFetch: ProbeFetchFn = async () => {
      fetchCalled = true
      throw new Error('HTTP must never be called in dry-run mode')
    }

    const opts = parseProbeCliArgs(['--input', jsonlPath, '--out', outPath, '--limit', '10'])
    const { summary, bundles } = await runReanchorProbe(opts, { fetchImpl: forbiddenFetch })

    expect(fetchCalled).toBe(false)
    expect(summary.mode).toBe('DRY_RUN')
    expect(summary.model).toBe(V55_JEV_MODEL)
    expect(summary.totalReceiptsRead).toBe(4)
    // BASE_BREAKDOWN excluded cleanly; MU, NVDA, MSFT retained
    expect(summary.supportedReceiptsFound).toBe(3)
    expect(summary.sampledReceipts).toBe(3)
    expect(summary.includesMu).toBe(true)
    expect(summary.uniqueSymbols).toEqual(['MSFT', 'MU', 'NVDA'])
    expect(summary.totalRequestsPrepared).toBe(6) // 3 forward + 3 reversed-Choice
    expect(summary.totalLintIssues).toBe(0)
    expect(summary.liveHttpCallsExecuted).toBe(0)
    expect(summary.totalInputTokensEstimate).toBeGreaterThan(6_000)
    expect(summary.totalPromoCostUsd).toBeGreaterThan(0)
    expect(summary.totalStandardCostUsd).toBeCloseTo(summary.totalPromoCostUsd * 2, 12)

    for (const bundle of bundles) {
      expect(bundle.forwardLintIssues).toEqual([])
      expect(bundle.reversedLintIssues).toEqual([])
      expect(bundle.reversed).not.toBeNull()
      expect(bundle.reversed!.wireOrderHash).not.toBe(bundle.forward.wireOrderHash)
      const est = estimateV55RequestTokensAndCost(bundle.forward.request)
      expect(est.standardCostNanoUsd).toBe(est.promoCostNanoUsd * 2n)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('injected mock fetch executes only under explicit --execute --confirm-spend-usd <= 2.00 + TYPESAFE_API_KEY', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bayn-jev116-probe-exec-'))
  try {
    const jsonlPath = join(dir, 'props.jsonl')
    writeFileSync(jsonlPath, JSON.stringify(fixtureReceipts[0]))

    const capturedHeaders: Readonly<Record<string, string>>[] = []
    const mockFetch: ProbeFetchFn = async (_url, init) => {
      capturedHeaders.push(init.headers)
      const names = v55ProposalQuestionNames('SUPPORT_RECOVERY')
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: V55_JEV_MODEL,
          usage: { input_tokens: 1_420, output_tokens: 0 },
          answers: {
            [v55SharedQuestionNames.regimeIdentifiable]: { type: 'noul', noul: 0.8 },
            [v55SharedQuestionNames.regime]: {
              type: 'choice',
              choice: 'clean_trend_continuation',
              confidence: 0.72,
              probabilities: {
                clean_trend_continuation: 0.7,
                range_breakout: 0.15,
                choppy_range: 0.1,
                exhaustion_reversal: 0.05,
              },
            },
            [v55SharedQuestionNames.vwapAlignment]: {
              type: 'choice',
              choice: 'bullish_above_vwap',
              confidence: 0.75,
              probabilities: {
                bullish_above_vwap: 0.75,
                bearish_below_vwap: 0.05,
                pinned_at_vwap: 0.1,
                whipsawing_vwap: 0.1,
              },
            },
            [v55SharedQuestionNames.volumeHealthy]: { type: 'noul', noul: 0.8 },
            [v55SharedQuestionNames.tapeClarity]: {
              type: 'score',
              score: 3.1,
              confidence: 0.65,
              probabilities: { '0': 0.04, '1': 0.06, '2': 0.16, '3': 0.34, '4': 0.4 },
            },
            [names.targetBeforeStop]: { type: 'noul', noul: 0.68 },
            [names.confirmed]: { type: 'noul', noul: 0.78 },
            [names.exhaustionTrap]: { type: 'noul', noul: 0.18 },
            [names.cleanliness]: {
              type: 'score',
              score: 3.0,
              confidence: 0.62,
              probabilities: { '0': 0.05, '1': 0.08, '2': 0.2, '3': 0.35, '4': 0.32 },
            },
            [names.momentum]: {
              type: 'score',
              score: 3.1,
              confidence: 0.64,
              probabilities: { '0': 0.04, '1': 0.08, '2': 0.18, '3': 0.36, '4': 0.34 },
            },
            [names.pathClarity]: {
              type: 'score',
              score: 3.2,
              confidence: 0.66,
              probabilities: { '0': 0.04, '1': 0.06, '2': 0.15, '3': 0.37, '4': 0.38 },
            },
          },
        }),
      }
    }

    // Without --confirm-spend-usd: refused even with API key
    await expect(
      runReanchorProbe(parseProbeCliArgs(['--input', jsonlPath, '--execute']), {
        apiKey: 'ts_mock_key',
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow(/confirm-spend-usd/i)
    expect(capturedHeaders.length).toBe(0)

    // With all guards satisfied: runs mock fetch (forward + reversed) and evaluates order drift
    const opts = parseProbeCliArgs(['--input', jsonlPath, '--execute', '--confirm-spend-usd', '0.50'])
    const { summary } = await runReanchorProbe(opts, { apiKey: 'ts_mock_key', fetchImpl: mockFetch })
    expect(summary.mode).toBe('EXECUTED')
    expect(summary.liveHttpCallsExecuted).toBe(2)
    expect(summary.choiceOrderDriftSummary.evaluatedPairs).toBe(1)
    expect(summary.choiceOrderDriftSummary.passedPairs).toBe(1)
    expect(summary.choiceOrderDriftSummary.maxObservedDrift).toBe(0)
    expect(capturedHeaders[0]?.['TypeSafe-Danger-Zone-Images']).toBe('true')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
