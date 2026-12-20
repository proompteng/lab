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

const SESSION_OPEN_MS = Date.parse('2026-12-18T14:30:00.000Z')
const MINUTE_MS = 60_000

const barIsoAt = (minuteOffset: number): string => new Date(SESSION_OPEN_MS + minuteOffset * MINUTE_MS).toISOString()
const barIdAt = (minuteOffset: number): string => `bar_${barIsoAt(minuteOffset)}`

/**
 * Writes an observed 85-bar full-session TSV fixture (>60 bars!) for MU, NVDA, and MSFT
 * with real structural anchors at known non-72% indices.
 */
const writeObservedSessionBarsTsv = (path: string) => {
  const lines: string[] = []
  const pushRow = (sym: string, minuteOffset: number, o: number, h: number, l: number, c: number, v: number) => {
    lines.push(
      `${sym}\t${barIsoAt(minuteOffset)}\t${o.toFixed(2)}\t${h.toFixed(2)}\t${l.toFixed(2)}\t${c.toFixed(2)}\t${v}\t${c.toFixed(2)}`,
    )
  }

  // 85 bars: bars 0..24 are early-session heavy volume (MU at $86.00 to shift true session VWAP far below 60-bar VWAP!)
  // Visible trailing 60-bar window at obs = minute 85 covers bars 25..84 (indices 0..59 in window).
  for (let m = 0; m < 85; m++) {
    // MU: SUPPORT_RECOVERY anchor at m = 39 (window index 14 — clearly NOT 72% = 43!)
    if (m < 25) {
      pushRow('MU', m, 86.0, 86.3, 85.7, 86.1, 180_000)
    } else if (m === 39) {
      pushRow('MU', m, 92.0, 92.2, 91.6, 92.1, 12_000)
    } else if (m === 84) {
      // Close at 92.30 (below 60-bar average ~92.60, yet ABOVE true 85-bar session VWAP ~87.20!)
      pushRow('MU', m, 92.35, 92.5, 92.2, 92.3, 8_000)
    } else {
      pushRow('MU', m, 92.6, 92.9, 92.3, 92.7, 8_000)
    }

    // NVDA: BASE_BREAKOUT anchor window m = 67..70 (window indices 42..45, 4-bar base, low = 132.20, high = 132.90)
    if (m >= 67 && m <= 70) {
      pushRow('NVDA', m, 132.5, 132.9, 132.2, 132.6, 15_000)
    } else if (m >= 71) {
      pushRow('NVDA', m, 133.1, 133.5, 133.0, 133.2, 18_000)
    } else {
      pushRow('NVDA', m, 132.6, 133.0, 132.3, 132.7, 14_000)
    }

    // MSFT: RESISTANCE_REJECTION anchor at m = 45 (window index 20, high = 452.75, stop = 452.82 > high)
    if (m === 45) {
      pushRow('MSFT', m, 452.1, 452.75, 451.9, 452.0, 16_000)
    } else if (m === 84) {
      pushRow('MSFT', m, 451.2, 451.4, 450.9, 451.0, 15_000)
    } else {
      pushRow('MSFT', m, 451.3, 451.7, 451.0, 451.2, 12_000)
    }
  }
  writeFileSync(path, lines.join('\n'))
}

const OBS_ISO = barIsoAt(85)

const fixtureReceipts: readonly HistoricalReceiptRecord[] = [
  {
    rid: 'a'.repeat(64),
    sym: 'MU',
    obs: OBS_ISO,
    proto: 'bayn.jev.protocol.v49',
    proposalId: '1'.repeat(64),
    setup: 'SUPPORT_RECOVERY',
    side: 'LONG',
    source: {
      setup: 'SUPPORT_RECOVERY',
      supportBarId: barIdAt(39), // window index 14 (85-60=25 -> 39-25=14)
      resistanceBarId: barIdAt(55),
    },
    stop: 91.5, // strictly < bar[39].low (91.60)
    target: 93.8,
    max_entry: 92.4,
    min_entry: null,
  },
  {
    rid: 'b'.repeat(64),
    sym: 'NVDA',
    obs: OBS_ISO,
    proto: 'bayn.jev.protocol.v49',
    proposalId: '2'.repeat(64),
    setup: 'BASE_BREAKOUT',
    side: 'LONG',
    source: {
      setup: 'BASE_BREAKOUT',
      firstBarId: barIdAt(67), // window index 42
      lastBarId: barIdAt(70), // window index 45
    },
    stop: 132.1, // strictly < base low (132.20)
    target: 135.4,
    max_entry: 133.2,
    min_entry: null,
  },
  {
    rid: 'c'.repeat(64),
    sym: 'MSFT',
    obs: OBS_ISO,
    proto: 'bayn.jev.protocol.v49',
    proposalId: '3'.repeat(64),
    setup: 'RESISTANCE_REJECTION',
    side: 'SHORT',
    source: {
      setup: 'RESISTANCE_REJECTION',
      resistanceBarId: barIdAt(45), // window index 20
      supportBarId: barIdAt(35),
    },
    stop: 452.82, // strictly > bar[45].high (452.75)
    target: 449.45,
    max_entry: null,
    min_entry: 450.95,
  },
  // Unsupported setup (BASE_BREAKDOWN) -> skipped cleanly
  {
    rid: 'd'.repeat(64),
    sym: 'INTC',
    obs: OBS_ISO,
    proto: 'bayn.jev.protocol.v41',
    proposalId: '4'.repeat(64),
    setup: 'BASE_BREAKDOWN',
    side: 'SHORT',
    stop: 24.5,
    target: 23.2,
    max_entry: null,
    min_entry: 24.0,
  },
  // Missing historical bars (symbol TSLA absent from TSV) -> MUST skip, NEVER fabricate candles!
  {
    rid: 'e'.repeat(64),
    sym: 'TSLA',
    obs: OBS_ISO,
    proto: 'bayn.jev.protocol.v49',
    proposalId: '5'.repeat(64),
    setup: 'SUPPORT_RECOVERY',
    side: 'LONG',
    source: { setup: 'SUPPORT_RECOVERY', supportBarId: barIdAt(40) },
    stop: 240.0,
    target: 248.0,
    max_entry: 243.0,
    min_entry: null,
  },
  // Unverified anchor (supportBarId missing from window) -> MUST skip, NEVER fall back to 72%!
  {
    rid: 'f'.repeat(64),
    sym: 'MU',
    obs: OBS_ISO,
    proto: 'bayn.jev.protocol.v49',
    proposalId: '6'.repeat(64),
    setup: 'SUPPORT_RECOVERY',
    side: 'LONG',
    source: { setup: 'SUPPORT_RECOVERY', supportBarId: 'bar_2026-12-18T11:00:00.000Z' },
    stop: 91.5,
    target: 93.8,
    max_entry: 92.4,
    min_entry: null,
  },
]

test('defaults strictly to --dry-run and rejects conflicting flags', () => {
  const opts = parseProbeCliArgs(['--input', '/tmp/receipts.jsonl', '--bars-tsv', '/tmp/bars.tsv'])
  expect(opts.dryRun).toBe(true)
  expect(opts.execute).toBe(false)
  expect(opts.includeReversedChoice).toBe(true)
  expect(opts.limit).toBe(150)
  expect(opts.barsTsvPaths).toEqual(['/tmp/bars.tsv'])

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

  expect(
    Result.isSuccess(
      validateExecutionGuard({
        dryRun: false,
        execute: true,
        confirmSpendUsd: 2.0,
        estimatedStandardCostUsd: 0.15,
        apiKey: 'ts_test_key',
      }),
    ),
  ).toBe(true)
})

test('fails closed when --bars-tsv is omitted or no receipts have verified observed bars (zero fabricated candles)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bayn-jev116-probe-nobars-'))
  try {
    const jsonlPath = join(dir, 'props.jsonl')
    const emptyTsv = join(dir, 'empty.tsv')
    writeFileSync(jsonlPath, JSON.stringify(fixtureReceipts[0]))
    writeFileSync(emptyTsv, '')

    await expect(runReanchorProbe(parseProbeCliArgs(['--input', jsonlPath]))).rejects.toThrow(/--bars-tsv/i)
    await expect(runReanchorProbe(parseProbeCliArgs(['--input', jsonlPath, '--bars-tsv', emptyTsv]))).rejects.toThrow(
      /No receipts could be verified/i,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dry-run verifies observed bars, exact anchors, true >60-bar session VWAP, zero lint issues, and zero HTTP calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bayn-jev116-probe-'))
  try {
    const jsonlPath = join(dir, 'props.jsonl')
    const barsPath = join(dir, 'bars.tsv')
    const outPath = join(dir, 'report.json')
    writeFileSync(jsonlPath, fixtureReceipts.map((r) => JSON.stringify(r)).join('\n'))
    writeObservedSessionBarsTsv(barsPath)

    let fetchCalled = false
    const forbiddenFetch: ProbeFetchFn = async () => {
      fetchCalled = true
      throw new Error('HTTP must never be called in dry-run mode')
    }

    const opts = parseProbeCliArgs(['--input', jsonlPath, '--bars-tsv', barsPath, '--out', outPath, '--limit', '10'])
    const { summary, bundles } = await runReanchorProbe(opts, { fetchImpl: forbiddenFetch })

    expect(fetchCalled).toBe(false)
    expect(summary.mode).toBe('DRY_RUN')
    expect(summary.model).toBe(V55_JEV_MODEL)
    expect(summary.totalReceiptsRead).toBe(6)
    expect(summary.verifiedReceiptsFound).toBe(3)
    expect(summary.skippedReceipts).toEqual({
      unsupportedSetupOrGeometry: 1, // INTC BASE_BREAKDOWN
      missingHistoricalBars: 1, // TSLA absent from TSV
      unverifiedStructuralAnchor: 1, // MU bogus barId
    })
    expect(summary.sampledReceipts).toBe(3)
    expect(summary.includesMu).toBe(true)
    expect(summary.uniqueSymbols).toEqual(['MSFT', 'MU', 'NVDA'])
    expect(summary.totalRequestsPrepared).toBe(6)
    expect(summary.totalLintIssues).toBe(0)
    expect(summary.liveHttpCallsExecuted).toBe(0)
    expect(summary.totalStandardCostUsd).toBeCloseTo(summary.totalPromoCostUsd * 2, 12)

    // Verify exact observed anchor indices (NEVER hardcoded 72% = 43!) and full-session VWAP on MU (>60 bars)
    const muBundle = bundles.find((b) => b.symbol === 'MU')!
    expect(muBundle.chartSource).toBe('REAL_BARS_TSV')
    expect(muBundle.anchorVerificationSource).toBe('RECEIPT_SOURCE_BAR_ID')
    expect(muBundle.anchorStartIndex).toBe(14)
    expect(muBundle.anchorEndIndex).toBe(14)
    expect(muBundle.sessionBarCount).toBe(85)
    expect(muBundle.visibleBarCount).toBe(60)
    // Early-session heavy volume at $86 keeps true session VWAP well below $89 (whereas 60-bar rolling VWAP is ~$92.60)
    expect(muBundle.sessionVwapUsd).toBeLessThan(89)
    expect(muBundle.forward.request.state.proposals.SUPPORT_RECOVERY?.latestCloseVsVwap).toBe('ABOVE')

    const nvdaBundle = bundles.find((b) => b.symbol === 'NVDA')!
    expect(nvdaBundle.anchorStartIndex).toBe(42)
    expect(nvdaBundle.anchorEndIndex).toBe(45)

    const msftBundle = bundles.find((b) => b.symbol === 'MSFT')!
    expect(msftBundle.anchorStartIndex).toBe(20)
    expect(msftBundle.anchorEndIndex).toBe(20)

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

test('injected mock fetch checks EVERY Choice question (intraday_regime AND vwap_trend_alignment) for order drift', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bayn-jev116-probe-exec-'))
  try {
    const jsonlPath = join(dir, 'props.jsonl')
    const barsPath = join(dir, 'bars.tsv')
    writeFileSync(jsonlPath, JSON.stringify(fixtureReceipts[0]))
    writeObservedSessionBarsTsv(barsPath)

    let callIndex = 0
    const capturedHeaders: Readonly<Record<string, string>>[] = []
    const mockFetch: ProbeFetchFn = async (_url, init) => {
      capturedHeaders.push(init.headers)
      callIndex += 1
      const isReversedCall = callIndex % 2 === 0
      const names = v55ProposalQuestionNames('SUPPORT_RECOVERY')
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: V55_JEV_MODEL,
          usage: { input_tokens: 1_420, output_tokens: 0 },
          answers: {
            [v55SharedQuestionNames.regimeIdentifiable]: { type: 'noul', noul: 0.8 },
            // intraday_regime stays perfectly invariant (0.00 drift)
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
            // vwap_trend_alignment drifts by 0.30 on the reversed call -> MUST fail the pair!
            [v55SharedQuestionNames.vwapAlignment]: isReversedCall
              ? {
                  type: 'choice',
                  choice: 'bullish_above_vwap',
                  confidence: 0.45,
                  probabilities: {
                    bullish_above_vwap: 0.45,
                    bearish_below_vwap: 0.05,
                    pinned_at_vwap: 0.4,
                    whipsawing_vwap: 0.1,
                  },
                }
              : {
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
              score: 3.0,
              confidence: 0.65,
              probabilities: { '0': 0.04, '1': 0.06, '2': 0.16, '3': 0.34, '4': 0.4 },
            },
            [names.targetBeforeStop]: { type: 'noul', noul: 0.68 },
            [names.confirmed]: { type: 'noul', noul: 0.78 },
            [names.exhaustionTrap]: { type: 'noul', noul: 0.18 },
            [names.cleanliness]: {
              type: 'score',
              score: 2.81,
              confidence: 0.62,
              probabilities: { '0': 0.05, '1': 0.08, '2': 0.2, '3': 0.35, '4': 0.32 },
            },
            [names.momentum]: {
              type: 'score',
              score: 2.88,
              confidence: 0.64,
              probabilities: { '0': 0.04, '1': 0.08, '2': 0.18, '3': 0.36, '4': 0.34 },
            },
            [names.pathClarity]: {
              type: 'score',
              score: 2.99,
              confidence: 0.66,
              probabilities: { '0': 0.04, '1': 0.06, '2': 0.15, '3': 0.37, '4': 0.38 },
            },
          },
        }),
      }
    }

    // Without --confirm-spend-usd: refused even with API key
    await expect(
      runReanchorProbe(parseProbeCliArgs(['--input', jsonlPath, '--bars-tsv', barsPath, '--execute']), {
        apiKey: 'ts_mock_key',
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow(/confirm-spend-usd/i)
    expect(capturedHeaders.length).toBe(0)

    // With all guards satisfied: runs mock fetch (forward + reversed) and catches vwap_trend_alignment drift!
    const opts = parseProbeCliArgs([
      '--input',
      jsonlPath,
      '--bars-tsv',
      barsPath,
      '--execute',
      '--confirm-spend-usd',
      '0.50',
    ])
    const { summary } = await runReanchorProbe(opts, { apiKey: 'ts_mock_key', fetchImpl: mockFetch })
    expect(summary.mode).toBe('EXECUTED')
    expect(summary.liveHttpCallsExecuted).toBe(2)
    expect(summary.choiceOrderDriftSummary.evaluatedPairs).toBe(1)
    expect(summary.choiceOrderDriftSummary.passedPairs).toBe(0)
    expect(summary.choiceOrderDriftSummary.evaluatedQuestions).toBe(2)
    expect(summary.choiceOrderDriftSummary.passedQuestions).toBe(1)
    expect(summary.choiceOrderDriftSummary.maxObservedDrift).toBeCloseTo(0.3, 6)
    expect(summary.choiceOrderDriftSummary.perQuestionMaxDrift[v55SharedQuestionNames.regime]).toBe(0)
    expect(summary.choiceOrderDriftSummary.perQuestionMaxDrift[v55SharedQuestionNames.vwapAlignment]).toBeCloseTo(
      0.3,
      6,
    )
    expect(capturedHeaders[0]?.['TypeSafe-Danger-Zone-Images']).toBe('true')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('probe rejects live HTTP responses with missing questions or contradictory Score distributions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bayn-jev116-probe-badresp-'))
  try {
    const jsonlPath = join(dir, 'props.jsonl')
    const barsPath = join(dir, 'bars.tsv')
    writeFileSync(jsonlPath, JSON.stringify(fixtureReceipts[0]))
    writeObservedSessionBarsTsv(barsPath)

    const opts = parseProbeCliArgs([
      '--input',
      jsonlPath,
      '--bars-tsv',
      barsPath,
      '--execute',
      '--confirm-spend-usd',
      '0.50',
    ])

    // Missing answers (only regimeIdentifiable returned instead of all 11 requested questions) -> MUST fail closed
    const missingQuestionsFetch: ProbeFetchFn = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        model: V55_JEV_MODEL,
        usage: { input_tokens: 1_400, output_tokens: 0 },
        answers: {
          [v55SharedQuestionNames.regimeIdentifiable]: { type: 'noul', noul: 0.8 },
        },
      }),
    })
    await expect(runReanchorProbe(opts, { apiKey: 'ts_mock_key', fetchImpl: missingQuestionsFetch })).rejects.toThrow(
      /request-aware validation/i,
    )

    // Contradictory Score expected value (score = 4 with all mass on level 1) -> MUST fail closed
    const names = v55ProposalQuestionNames('SUPPORT_RECOVERY')
    const contradictoryScoreFetch: ProbeFetchFn = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        model: V55_JEV_MODEL,
        usage: { input_tokens: 1_400, output_tokens: 0 },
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
            score: 3.0,
            confidence: 0.65,
            probabilities: { '0': 0.04, '1': 0.06, '2': 0.16, '3': 0.34, '4': 0.4 },
          },
          [names.targetBeforeStop]: { type: 'noul', noul: 0.68 },
          [names.confirmed]: { type: 'noul', noul: 0.78 },
          [names.exhaustionTrap]: { type: 'noul', noul: 0.18 },
          [names.cleanliness]: {
            type: 'score',
            score: 4,
            confidence: 0.99,
            probabilities: { '0': 0, '1': 1, '2': 0, '3': 0, '4': 0 },
          },
          [names.momentum]: {
            type: 'score',
            score: 2.88,
            confidence: 0.64,
            probabilities: { '0': 0.04, '1': 0.08, '2': 0.18, '3': 0.36, '4': 0.34 },
          },
          [names.pathClarity]: {
            type: 'score',
            score: 2.99,
            confidence: 0.66,
            probabilities: { '0': 0.04, '1': 0.06, '2': 0.15, '3': 0.37, '4': 0.38 },
          },
        },
      }),
    })
    await expect(runReanchorProbe(opts, { apiKey: 'ts_mock_key', fetchImpl: contradictoryScoreFetch })).rejects.toThrow(
      /request-aware validation/i,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
