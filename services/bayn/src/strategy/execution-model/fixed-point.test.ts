import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { intradayExecutionModel } from '../intraday-market'
import { desiredQuantityAtoms, MAX_LEVERAGED_TARGET_WEIGHT } from './fixed-point'
import { MICROS, WEIGHT_SCALE, type ExecutionModelFailure } from './model'

const success = <A>(result: Result.Result<A, ExecutionModelFailure>): A => {
  expect(Result.isSuccess(result)).toBe(true)
  if (Result.isFailure(result)) throw new Error(result.failure._tag)
  return result.success
}

const failure = <A>(result: Result.Result<A, ExecutionModelFailure>): ExecutionModelFailure => {
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isSuccess(result)) throw new Error('expected fixed-point failure')
  return result.failure
}

describe('desiredQuantityAtoms leveraged sizing bounds', () => {
  const equityMicros = 100_000n * MICROS
  const priceMicros = 100n * MICROS

  test('defaults to unleveraged maximumWeight = 1', () => {
    expect(success(desiredQuantityAtoms(equityMicros, 1, priceMicros, intradayExecutionModel))).toBe(1_000_000_000_000n)
    expect(failure(desiredQuantityAtoms(equityMicros, 1.000_001, priceMicros, intradayExecutionModel))).toMatchObject({
      _tag: 'InvalidDesiredQuantity',
      reason: 'weight-exceeds-one',
    })
    expect(failure(desiredQuantityAtoms(equityMicros, 1.25, priceMicros, intradayExecutionModel))).toMatchObject({
      _tag: 'InvalidDesiredQuantity',
      reason: 'weight-exceeds-one',
    })
  })

  test('allows explicitly bounded leveraged weights up to 4x Reg-T ceiling', () => {
    expect(MAX_LEVERAGED_TARGET_WEIGHT).toBe(4)
    expect(
      success(desiredQuantityAtoms(equityMicros, 1.25, priceMicros, intradayExecutionModel, { maximumWeight: 1.25 })),
    ).toBe(1_250_000_000_000n)
    expect(
      success(desiredQuantityAtoms(equityMicros, 4, priceMicros, intradayExecutionModel, { maximumWeight: 4 })),
    ).toBe(4_000_000_000_000n)
    expect(
      failure(desiredQuantityAtoms(equityMicros, 1.26, priceMicros, intradayExecutionModel, { maximumWeight: 1.25 })),
    ).toMatchObject({
      _tag: 'InvalidDesiredQuantity',
      reason: 'weight-exceeds-one',
    })
  })

  test('fails closed on invalid maximumWeight values', () => {
    const cases: readonly {
      readonly value: number
      readonly reason: 'negative' | 'not-finite' | 'precision-exceeded'
    }[] = [
      { value: 0, reason: 'negative' },
      { value: -1, reason: 'negative' },
      { value: Number.NaN, reason: 'not-finite' },
      { value: Number.POSITIVE_INFINITY, reason: 'not-finite' },
      { value: 4.01, reason: 'precision-exceeded' },
      { value: 1.123_456_789_012_3, reason: 'precision-exceeded' },
    ]
    for (const { value, reason } of cases) {
      expect(
        failure(desiredQuantityAtoms(equityMicros, 0.5, priceMicros, intradayExecutionModel, { maximumWeight: value })),
      ).toMatchObject({
        _tag: 'InvalidFixedPointNumber',
        field: 'maximum target weight',
        value,
        scale: Number(WEIGHT_SCALE),
        reason,
      })
    }
  })
})
