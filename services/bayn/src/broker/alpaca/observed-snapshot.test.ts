import { canonicalHashV1Result } from '../../hash'
import { describe, expect, test } from 'bun:test'
import { Effect, Fiber, Result } from 'effect'

import { observedBrokerSnapshotFixture } from './observed-snapshot.fixture'
import { freezeMaterialization, freezeMaterializationEffect, isFrozenEvidence } from '../../immutable-evidence'
import {
  decodeObservedBrokerSnapshot,
  decodeObservedBrokerSnapshotEffect,
  freezeVerifiedBrokerObservation,
  freezeVerifiedBrokerObservationEffect,
  isValidObservedBrokerState,
  isVerifiedImmutableBrokerSnapshot,
  observedBrokerState,
  validateObservedBrokerSnapshot,
} from './observed-snapshot'

const observedAt = '2026-09-30T20:00:00.000Z'
const fixture = (timestamp: string) => observedBrokerSnapshotFixture('test-account', observedAt, timestamp)

describe('persisted broker timestamp evidence', () => {
  test.each(['startedAt', 'createdAt', 'updatedAt', 'filledAt'] as const)(
    'rejects empty %s before and after a valid source timestamp',
    async (field) => {
      const source = fixture('2026-09-29T17:15:20.123Z')
      const value =
        field === 'startedAt'
          ? { ...source, startedAt: '' }
          : {
              ...source,
              recentOrders: { ...source.recentOrders, value: [{ ...source.recentOrders.value[0]!, [field]: '' }] },
            }
      expect(isValidObservedBrokerState(observedBrokerState(value))).toBe(false)
      expect(Result.isFailure(decodeObservedBrokerSnapshot(value))).toBe(true)
      expect(Result.isFailure(await Effect.runPromise(decodeObservedBrokerSnapshotEffect(value)))).toBe(true)
    },
  )

  test.each([
    'createdAt',
    'updatedAt',
    'submittedAt',
    'filledAt',
    'expiredAt',
    'canceledAt',
    'failedAt',
    'replacedAt',
  ] as const)('preserves source precision in order %s and rejects invalid calendar dates', (field) => {
    const source = fixture('2026-09-29T17:15:20.123Z')
    const row = source.recentOrders.value[0]
    expect(row).toBeDefined()
    const value = {
      ...source,
      recentOrders: { ...source.recentOrders, value: [{ ...row, [field]: '2026-09-29T17:15:20.123456Z' }] },
    }
    expect(Result.getOrThrow(decodeObservedBrokerSnapshot(value)).recentOrders.value[0]?.[field]).toBe(
      '2026-09-29T17:15:20.123456Z',
    )
    expect(
      Result.isFailure(
        decodeObservedBrokerSnapshot({
          ...value,
          recentOrders: { ...value.recentOrders, value: [{ ...row, [field]: '2026-02-30T17:15:20.123456Z' }] },
        }),
      ),
    ).toBe(true)
  })
  test.each(['', '.1', '.12', '.123', '.1234', '.12345', '.123456', '.1234567', '.12345678', '.123456789'])(
    'preserves the original UTC source precision %s through JSON decoding and hashing',
    (fraction) => {
      const source = fixture(`2026-09-29T17:15:20${fraction}Z`)
      const decoded = Result.getOrThrow(decodeObservedBrokerSnapshot(JSON.parse(JSON.stringify(source))))
      expect<unknown>(decoded).toEqual(source)
      expect(Result.getOrThrow(canonicalHashV1Result(decoded))).toBe(Result.getOrThrow(canonicalHashV1Result(source)))
      expect(decoded.recentOrders.value[0]?.createdAt).toBe(`2026-09-29T17:15:20${fraction}Z`)
      expect(decoded.recentFills.value.items[0]?.transactionTime).toBe(`2026-09-29T17:15:20${fraction}Z`)
    },
  )
  test.each([
    '2026-02-30T17:15:20.123456Z',
    '2026-13-29T17:15:20Z',
    '2026-09-29T24:15:20Z',
    '2026-09-29T17:60:20Z',
    '2026-09-29T17:15:60Z',
    '2026-09-29T17:15:20.Z',
    '2026-09-29T17:15:20.1234567890Z',
    '2026-09-29T17:15:20.123+00:00',
    'not-a-timestamp',
  ])('rejects malformed source timestamp %s', (timestamp) => {
    expect(Result.isFailure(decodeObservedBrokerSnapshot(fixture(timestamp)))).toBe(true)
  })
  test('keeps observation clocks canonical even when source timestamps have greater precision', () => {
    const source = fixture('2026-09-29T17:15:20.123456Z')
    expect(
      Result.isFailure(decodeObservedBrokerSnapshot({ ...source, observedAt: '2026-09-30T20:00:00.000001Z' })),
    ).toBe(true)
    expect(Result.isFailure(decodeObservedBrokerSnapshot({ ...source, startedAt: '2026-09-30T20:00:00Z' }))).toBe(true)
  })
})

test('persisted broker observations retain USD crypto fee identity without admitting a mixed-asset debit', () => {
  const source = fixture('2026-09-29T17:15:20.123Z')
  const fee = {
    accountId: 'test-account',
    activityId: 'crypto-usd-fee',
    date: '2026-09-30' as const,
    netAmountMicros: '-200000',
    cryptoCashFee: true as const,
  }
  const value = {
    ...source,
    snapshot: {
      ...source.snapshot,
      history: {
        ...source.snapshot.history,
        fees: [{ value: fee, evidence: source.snapshot.account.evidence }],
      },
    },
  }
  const decoded = Result.getOrThrow(decodeObservedBrokerSnapshot(JSON.parse(JSON.stringify(value))))
  expect(decoded.snapshot.history.fees[0]?.value).toEqual(fee)
  expect(Result.getOrThrow(canonicalHashV1Result(decoded))).toBe(Result.getOrThrow(canonicalHashV1Result(value)))
  expect(
    Result.isFailure(
      decodeObservedBrokerSnapshot({
        ...value,
        snapshot: {
          ...value.snapshot,
          history: {
            ...value.snapshot.history,
            fees: [
              {
                value: { ...fee, coinDebit: { symbol: 'ETH/USD', quantityAtoms: '1', priceAtoms: '100000000000' } },
                evidence: source.snapshot.account.evidence,
              },
            ],
          },
        },
      }),
    ),
  ).toBe(true)
})

describe('retained broker snapshot evidence', () => {
  test.each(['sync', 'chunked'])('%s traversal never certifies a proxy or its ancestors', async (mode) => {
    const target = { accountId: 'test-account' }
    const proxy = new Proxy(target, {})
    const value = { rows: [{ value: proxy }] }
    if (mode === 'sync') freezeMaterialization(value)
    else await Effect.runPromise(freezeMaterializationEffect(value))
    expect(Object.isFrozen(target)).toBe(false)
    expect(isFrozenEvidence(proxy)).toBe(false)
    expect(isFrozenEvidence(value.rows[0])).toBe(false)
    expect(isFrozenEvidence(value.rows)).toBe(false)
    expect(isFrozenEvidence(value)).toBe(false)
  })

  test('interruption cannot certify a partial snapshot or leave stale account facts on retry', async () => {
    const source = fixture('2026-09-29T17:15:20.123Z')
    const history = source.snapshot.history
    const rows = Array.from({ length: 600 }, () => structuredClone(history.orders.rows[0]!))
    const value = {
      ...source,
      snapshot: { ...source.snapshot, history: { ...history, orders: { ...history.orders, rows } } },
    }
    const rejected = () =>
      Effect.runPromise(Effect.flip(validateObservedBrokerSnapshot(value, 'test-account', observedAt, 1000)))
    const fiber = Effect.runFork(freezeVerifiedBrokerObservationEffect(value))
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(isFrozenEvidence(rows[0])).toBe(true)
    expect(isFrozenEvidence(rows.at(-1))).toBe(false)
    expect(isFrozenEvidence(value)).toBe(false)
    expect(isVerifiedImmutableBrokerSnapshot(value.snapshot)).toBe(false)

    Object.assign(rows.at(-1)!.value, { accountId: 'another-account' })
    expect((await rejected()).message).toContain('account-mismatch')
    await Effect.runPromise(freezeVerifiedBrokerObservationEffect(value))
    expect(isVerifiedImmutableBrokerSnapshot(value.snapshot)).toBe(true)
    expect(isFrozenEvidence(rows.at(-1))).toBe(true)
    expect((await rejected()).message).toContain('account-mismatch')
    expect(isVerifiedImmutableBrokerSnapshot(structuredClone(value.snapshot))).toBe(false)
  })

  test('retains the latest open-order clock independently of older history source timestamps', async () => {
    const source = fixture('2026-09-29T17:15:20.123Z')
    const order = source.recentOrders.value[0]!
    const value = {
      ...source,
      openOrders: { ...source.openOrders, value: [order, { ...order, observedAt: '2026-09-30T20:00:00.001Z' }] },
    }
    freezeVerifiedBrokerObservation(value)
    const error = await Effect.runPromise(
      Effect.flip(validateObservedBrokerSnapshot(value, 'test-account', observedAt, 1000)),
    )
    expect(error.message).toContain('future-observation')
    expect(await Effect.runPromise(validateObservedBrokerSnapshot(source, 'test-account', observedAt, 1000))).toBe(
      source,
    )
  })
})
