import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { formalModelExecutable, runFormalModel } from '../../src/system-assessment/formal-model.test-support'
import {
  E_PROCESS_SCALE,
  defaultSequentialEProcessConfig,
  directedReturnDifferencesMicros,
  evaluateAdaptiveReturnSeries,
  maxSafeBetMicros,
  runSequentialEProcess,
  selectEBhStrategies,
  unsafeBrandStoppedEValue,
} from '../../src/system-assessment/sequential-confidence'

const formal = formalModelExecutable === undefined ? describe.skip : describe

formal('sequential betting e-process, directed return quantization, and normalized e-BH conform to Lean', () => {
  test('adaptive promotion, decay demotion, stopped witnesses, peak adjusters, and random trajectories match Bayn.SequentialConfidence', () => {
    const returnBound = BigInt(defaultSequentialEProcessConfig.returnBoundMicros)
    const maxBet = maxSafeBetMicros(E_PROCESS_SCALE, returnBound, 750_000n)
    const adaptiveCases: readonly (readonly bigint[])[] = [
      Array.from({ length: 120 }, (_, i) => (i % 2 === 0 ? 6_500n : -1_500n)),
      [...Array.from({ length: 24 }, () => 18_000n), ...Array.from({ length: 30 }, () => -22_000n)],
      Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 10_000n : -10_000n)),
      [],
    ]

    const randomTrajectories = fc.sample(
      fc.array(
        fc
          .record({
            betMicros: fc.bigInt({ min: 0n, max: maxBet }),
            decayBetMicros: fc.bigInt({ min: 0n, max: maxBet }),
            diffMicros: fc.bigInt({ min: -returnBound, max: returnBound }),
            slack: fc.bigInt({ min: 0n, max: 5_000n }),
          })
          .map(({ betMicros, decayBetMicros, diffMicros, slack }) => {
            const rawDecay = diffMicros + slack
            const decayDiffMicros = rawDecay > returnBound ? returnBound : rawDecay
            return {
              betMicros: betMicros.toString(),
              decayBetMicros: decayBetMicros.toString(),
              diffMicros: diffMicros.toString(),
              decayDiffMicros: decayDiffMicros.toString(),
            }
          }),
        { minLength: 0, maxLength: 15 },
      ),
      { numRuns: 50, seed: 20261128 },
    )

    const allProduction = [
      ...adaptiveCases.map((series) =>
        Result.getOrThrow(evaluateAdaptiveReturnSeries(defaultSequentialEProcessConfig, series)),
      ),
      ...randomTrajectories.map((steps) =>
        Result.getOrThrow(runSequentialEProcess(defaultSequentialEProcessConfig, steps)),
      ),
    ]

    const leaned = runFormalModel(
      allProduction.map((production) => ({
        operation: 'sequentialEProcess',
        scale: defaultSequentialEProcessConfig.scale,
        initialWealth: defaultSequentialEProcessConfig.initialWealth,
        promotionMultiplier: defaultSequentialEProcessConfig.promotionMultiplier,
        decayMultiplier: defaultSequentialEProcessConfig.decayMultiplier,
        steps: production.auditSteps,
      })),
    )

    expect(leaned).toEqual(
      allProduction.map((production) => ({
        wealth: production.wealth,
        peakWealth: production.diagnosticPeakWealth,
        selectorEValue: production.selectorEValue.wealth,
        adjustedPeakEValue: production.adjustedPeakEValue.wealth,
        decayWealth: production.decayWealth,
        peakDecayWealth: production.peakDecayWealth,
        steps: production.steps,
        promoted: production.promoted,
        decayed: production.decayed,
      })),
    )
  })

  test('directed floor/ceil return quantization conforms to Bayn.directedPromotionDiffMicros and Bayn.directedDecayDiffMicros', () => {
    const samples = fc.sample(
      fc.record({
        candPnl: fc.bigInt({ min: -50_000_000n, max: 50_000_000n }),
        candEq: fc.bigInt({ min: 1_000_000n, max: 500_000_000n }),
        benchPnl: fc.bigInt({ min: -50_000_000n, max: 50_000_000n }),
        benchEq: fc.bigInt({ min: 1_000_000n, max: 500_000_000n }),
      }),
      { numRuns: 60, seed: 20261205 },
    )

    const production = samples.map((sample) =>
      Result.getOrThrow(
        directedReturnDifferencesMicros(
          sample.candPnl,
          sample.candEq,
          sample.benchPnl,
          sample.benchEq,
          E_PROCESS_SCALE,
        ),
      ),
    )

    const leaned = runFormalModel(
      samples.map((sample) => ({
        operation: 'directedReturnDiff',
        scale: E_PROCESS_SCALE.toString(),
        candPnl: sample.candPnl.toString(),
        candEq: sample.candEq.toString(),
        benchPnl: sample.benchPnl.toString(),
        benchEq: sample.benchEq.toString(),
      })),
    )

    expect(leaned).toEqual(
      production.map((row) => ({
        promotionDiffMicros: row.promotionDiffMicros.toString(),
        decayDiffMicros: row.decayDiffMicros.toString(),
      })),
    )
  })

  test('normalized Wang-Ramdas e-BH with heterogeneous W0 scales conforms to Bayn.eBhSelectedCountNormalized', () => {
    const samples = fc.sample(
      fc
        .tuple(
          fc.bigInt({ min: 1n, max: 10n }),
          fc.bigInt({ min: 1n, max: 50n }),
          fc.array(
            fc.record({
              wealth: fc.bigInt({ min: 0n, max: 200_000_000_000n }),
              initialWealth: fc.bigInt({ min: 1_000_000n, max: 50_000_000_000n }),
            }),
            { minLength: 0, maxLength: 10 },
          ),
        )
        .map(([num, extra, rows]) => [num, num + extra, rows] as const),
      { numRuns: 60, seed: 20261129 },
    )

    const production = samples.map(([alphaNum, alphaDenom, rows]) =>
      Result.getOrThrow(
        selectEBhStrategies(
          rows.map((row, index) => ({
            strategyId: `sleeve-${index}`,
            selectorEValue: unsafeBrandStoppedEValue(row.wealth, row.initialWealth),
          })),
          alphaDenom,
          alphaNum,
        ),
      ),
    )

    const leaned = runFormalModel(
      samples.map(([alphaNum, alphaDenom, rows]) => ({
        operation: 'eBhSelectNormalized',
        alphaNum: alphaNum.toString(),
        alphaDenom: alphaDenom.toString(),
        values: rows.map((row) => ({
          wealth: row.wealth.toString(),
          initialWealth: row.initialWealth.toString(),
        })),
      })),
    )

    expect(leaned).toEqual(production.map((row) => ({ selectedCount: row.selectedCount })))
  })
})
