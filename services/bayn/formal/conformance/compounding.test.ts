import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { OrderSide, OrderType } from '../../src/execution/contracts'
import { protectionCloseReducesPosition } from '../../src/execution/protection-close-basis'
import {
  COMPOUNDING_SCALE,
  cppiCostReservedLeverageMicros,
  cppiLeverageMicros,
  drawdownBarrierFloor,
  fractionalKellyMicros,
  hasPositiveMarginalLogGrowth,
  stepMultiplicativeWealthNet,
} from '../../src/compounding/kernel'
import { allocateMetaPortfolio, updateSleeveScoreLogGradientMicros } from '../../src/compounding/meta-allocator'
import { formalModelExecutable, runFormalModel } from '../../src/system-assessment/formal-model.test-support'

const formal = formalModelExecutable === undefined ? describe.skip : describe

formal('compounding kernel and active production strategies conform to Lean', () => {
  test('CPPI drawdown barrier, wealth step, fractional Kelly, and marginal log-growth conform to Bayn.CompoundingKernel', () => {
    const cppiSamples = fc.sample(
      fc.record({
        peak: fc.bigInt({ min: 1_000_000_000n, max: 500_000_000_000n }),
        maxDrawdownMicros: fc.bigInt({ min: 50_000n, max: 250_000n }),
        maxStepLossMicros: fc.bigInt({ min: 10_000n, max: 100_000n }),
        maxStepCostMicros: fc.bigInt({ min: 0n, max: 50_000_000n }),
        maxLeverageMicros: fc.bigInt({ min: 500_000n, max: 4_000_000n }),
        cushionPct: fc.bigInt({ min: 0n, max: 500_000n }),
        returnMicros: fc.bigInt({ min: -100_000n, max: 100_000n }),
      }),
      { numRuns: 40, seed: 20261130 },
    )

    const cppiRows = cppiSamples.map((sample) => {
      const floor = drawdownBarrierFloor(COMPOUNDING_SCALE, sample.peak, sample.maxDrawdownMicros)
      const wealth = floor + sample.maxStepCostMicros + ((sample.peak - floor) * sample.cushionPct) / COMPOUNDING_SCALE
      const actualPeak = wealth > sample.peak ? wealth : sample.peak
      const actualFloor = drawdownBarrierFloor(COMPOUNDING_SCALE, actualPeak, sample.maxDrawdownMicros)
      const clampedReturn =
        sample.returnMicros < -sample.maxStepLossMicros ? -sample.maxStepLossMicros : sample.returnMicros
      const costMicros = sample.maxStepCostMicros / 2n
      const lev =
        sample.maxStepCostMicros === 0n
          ? cppiLeverageMicros(
              COMPOUNDING_SCALE,
              wealth,
              actualPeak,
              sample.maxDrawdownMicros,
              sample.maxStepLossMicros,
              sample.maxLeverageMicros,
            )
          : cppiCostReservedLeverageMicros(
              COMPOUNDING_SCALE,
              wealth,
              actualPeak,
              sample.maxDrawdownMicros,
              sample.maxStepLossMicros,
              sample.maxStepCostMicros,
              sample.maxLeverageMicros,
            )
      const nextWealth = stepMultiplicativeWealthNet(COMPOUNDING_SCALE, wealth, lev, costMicros, clampedReturn)
      return {
        request: {
          operation: 'compoundingKernel',
          scale: COMPOUNDING_SCALE.toString(),
          wealth: wealth.toString(),
          peak: actualPeak.toString(),
          maxDrawdownMicros: sample.maxDrawdownMicros.toString(),
          maxStepLossMicros: sample.maxStepLossMicros.toString(),
          maxStepCostMicros: sample.maxStepCostMicros.toString(),
          costMicros: costMicros.toString(),
          maxLeverageMicros: sample.maxLeverageMicros.toString(),
          returnMicros: clampedReturn.toString(),
        },
        expected: {
          barrierFloor: actualFloor.toString(),
          cppiLeverageMicros: lev.toString(),
          nextWealth: nextWealth.toString(),
          survivedBarrier: nextWealth >= actualFloor,
        },
      }
    })

    const kellySamples = fc.sample(
      fc.record({
        meanMicros: fc.bigInt({ min: -5_000n, max: 10_000n }),
        varianceMicros2: fc.bigInt({ min: 1_000_000n, max: 500_000_000n }),
        fractionMicros: fc.bigInt({ min: 100_000n, max: 1_000_000n }),
        maxLeverageMicros: fc.bigInt({ min: 500_000n, max: 5_000_000n }),
      }),
      { numRuns: 30, seed: 20261201 },
    )

    const kellyRows = kellySamples.map((sample) => ({
      request: {
        operation: 'fractionalKelly',
        scale: COMPOUNDING_SCALE.toString(),
        meanMicros: sample.meanMicros.toString(),
        varianceMicros2: sample.varianceMicros2.toString(),
        fractionMicros: sample.fractionMicros.toString(),
        maxLeverageMicros: sample.maxLeverageMicros.toString(),
      },
      expected: {
        leverageMicros: fractionalKellyMicros(
          COMPOUNDING_SCALE,
          sample.meanMicros,
          sample.varianceMicros2,
          sample.fractionMicros,
          sample.maxLeverageMicros,
        ).toString(),
      },
    }))

    const orthoSamples = fc.sample(
      fc.record({
        newMeanMicros: fc.bigInt({ min: -5_000n, max: 10_000n }),
        newVolMicros: fc.bigInt({ min: 1_000n, max: 50_000n }),
        portfolioMeanMicros: fc.bigInt({ min: -5_000n, max: 10_000n }),
        portfolioVolMicros: fc.bigInt({ min: 1_000n, max: 50_000n }),
        corrMicros: fc.bigInt({ min: -1_000_000n, max: 1_000_000n }),
      }),
      { numRuns: 40, seed: 20261202 },
    )

    const orthoRows = orthoSamples.map((sample) => ({
      request: {
        operation: 'marginalLogGrowth',
        scale: COMPOUNDING_SCALE.toString(),
        newMeanMicros: sample.newMeanMicros.toString(),
        newVolMicros: sample.newVolMicros.toString(),
        portfolioMeanMicros: sample.portfolioMeanMicros.toString(),
        portfolioVolMicros: sample.portfolioVolMicros.toString(),
        corrMicros: sample.corrMicros.toString(),
      },
      expected: {
        positive: hasPositiveMarginalLogGrowth({ scale: COMPOUNDING_SCALE, ...sample }),
      },
    }))

    const allRequests = [...cppiRows, ...kellyRows, ...orthoRows]
    const leaned = runFormalModel(allRequests.map((row) => row.request))
    expect(leaned).toEqual(allRequests.map((row) => row.expected))
  })

  test('protection-close-basis conforms to Bayn.ActiveStrategies', () => {
    const closeCases = [
      { inventory: 5_000_000_000n, side: OrderSide.Sell, quantity: 5_000_000_000n },
      { inventory: 5_000_000_000n, side: OrderSide.Buy, quantity: 1_000_000_000n },
      { inventory: -5_000_000_000n, side: OrderSide.Buy, quantity: 3_000_000_000n },
      { inventory: -5_000_000_000n, side: OrderSide.Sell, quantity: 3_000_000_000n },
      { inventory: -5_000_000_000n, side: OrderSide.Buy, quantity: 6_000_000_000n },
    ] as const

    const hash = 'a'.repeat(64)
    const closeExpected = closeCases.map(({ inventory, side, quantity }) => {
      const reduces = protectionCloseReducesPosition(
        {
          proofId: hash,
          accountId: 'acct-1',
          cycleId: hash,
          reconciliationId: hash,
          authorityGenerationHash: hash,
          protectionIntentId: hash,
          symbol: 'SPY',
          signedQuantityAtoms: inventory.toString(),
          checkedAt: '2026-04-06T15:00:00.000Z',
          releasedOrderIds: ['ord-1', 'ord-2'],
        },
        {
          accountId: 'acct-1',
          cycleId: hash,
          authorityGenerationHash: hash,
          symbol: 'SPY',
          side,
          quantityAtoms: quantity.toString(),
          orderType: OrderType.Limit,
        },
      )
      const postInventory = side === OrderSide.Sell ? inventory - quantity : inventory + quantity
      return { reduces, postInventory: postInventory.toString() }
    })

    const leaned = runFormalModel(
      closeCases.map(({ inventory, side, quantity }) => ({
        operation: 'activeStrategyInvariants',
        kind: 'signedCloseReducesExposure',
        inventory: inventory.toString(),
        side,
        quantity: quantity.toString(),
      })),
    )

    expect(leaned).toEqual(closeExpected)
  })

  test('two-tier water-filling meta-allocator weights, residual carry, and log-gradient score updates conform to Bayn.MetaAllocator', () => {
    const samples = fc.sample(
      fc.record({
        globalKill: fc.boolean(),
        totalCapMicros: fc.bigInt({ min: 0n, max: 2_000_000n }),
        aggregateExperimentCapMicros: fc.bigInt({ min: 0n, max: 150_000n }),
        shadowMicroCapMicros: fc.bigInt({ min: 0n, max: 50_000n }),
        sleeves: fc.array(
          fc.record({
            scoreMicros: fc.bigInt({ min: 0n, max: 5_000_000n }).map(String),
            promoted: fc.boolean(),
            decayed: fc.boolean(),
            killed: fc.boolean(),
            maxWeightMicros: fc.bigInt({ min: 0n, max: 1_500_000n }).map(String),
          }),
          { minLength: 0, maxLength: 6 },
        ),
      }),
      { numRuns: 50, seed: 20261203 },
    )

    const allocRows = samples.map((sample) => {
      const sleeves = sample.sleeves.map((row, index) => ({ ...row, sleeveId: `sleeve-${index}` }))
      const plan = Result.getOrThrow(
        allocateMetaPortfolio({
          globalKill: sample.globalKill,
          totalCapMicros: sample.totalCapMicros.toString(),
          aggregateExperimentCapMicros: sample.aggregateExperimentCapMicros.toString(),
          shadowMicroCapMicros: sample.shadowMicroCapMicros.toString(),
          sleeves,
        }),
      )
      return {
        request: {
          operation: 'metaAllocator',
          globalKill: sample.globalKill,
          totalCapMicros: sample.totalCapMicros.toString(),
          aggregateExperimentCapMicros: sample.aggregateExperimentCapMicros.toString(),
          shadowMicroCapMicros: sample.shadowMicroCapMicros.toString(),
          sleeves,
        },
        expected: {
          weightsMicros: plan.allocations.map((row) => row.weightMicros),
          residualCarryMicros: plan.residualCarryMicros,
        },
      }
    })

    const scoreSamples = fc.sample(
      fc.record({
        floorScore: fc.bigInt({ min: 1_000n, max: 200_000n }),
        score: fc.bigInt({ min: 0n, max: 5_000_000n }),
        learningRateMicros: fc.bigInt({ min: 0n, max: 2_000_000n }),
        sleeveReturnMicros: fc.bigInt({ min: -400_000n, max: 400_000n }),
        portfolioReturnMicros: fc.bigInt({ min: -300_000n, max: 300_000n }),
      }),
      { numRuns: 30, seed: 20261204 },
    )

    const scoreRows = scoreSamples.map((sample) => ({
      request: {
        operation: 'updateSleeveScore',
        scale: COMPOUNDING_SCALE.toString(),
        floorScore: sample.floorScore.toString(),
        score: sample.score.toString(),
        learningRateMicros: sample.learningRateMicros.toString(),
        sleeveReturnMicros: sample.sleeveReturnMicros.toString(),
        portfolioReturnMicros: sample.portfolioReturnMicros.toString(),
      },
      expected: {
        scoreMicros: updateSleeveScoreLogGradientMicros(
          COMPOUNDING_SCALE,
          sample.floorScore,
          sample.score,
          sample.learningRateMicros,
          sample.sleeveReturnMicros,
          sample.portfolioReturnMicros,
        ).toString(),
      },
    }))

    const all = [...allocRows, ...scoreRows]
    const leaned = runFormalModel(all.map((row) => row.request))
    expect(leaned).toEqual(all.map((row) => row.expected))
  })
})
