import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { CryptoFeeTier, effectiveCryptoFeeTier } from './broker/crypto-fees'
import { compareCodePoint } from './compare'
import { hasExpiredUnusedEntryAdmission, unusedEntryExpiresAt } from './cycle/entry-admission'
import { decideSharedMarketDataWake } from './execution/controller-wake'
import { equityShortIsEligible } from './execution/equity-short'
import { ceilDivNonNegative, ceilDivSigned, floorDivSigned } from './fixed-point'
import { entryInferenceAvailableAt, JevOutcome, type JevEvaluationReceipt } from './jev/evidence'
import { createBoundedLruMap } from './lru'
import { decodeAtomsString, decodeMicrosString, decodeSha256Hex, decodeUtcInstant } from './schemas'
import {
  accountTradingDate,
  newYorkDateFromEpochMillis,
  parseUtcInstantMillis,
  parseUtcMillis,
  parseUtcMillisResult,
} from './time'

describe('canonical primitives (lru, fixed-point, compare, time)', () => {
  test('property: createBoundedLruMap never exceeds capacity and evicts least-recently-used entry', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8 }),
        fc.array(
          fc.oneof(
            fc.record({ op: fc.constant('set' as const), key: fc.integer({ min: 0, max: 12 }), val: fc.integer() }),
            fc.record({ op: fc.constant('get' as const), key: fc.integer({ min: 0, max: 12 }) }),
            fc.record({ op: fc.constant('del' as const), key: fc.integer({ min: 0, max: 12 }) }),
          ),
          { maxLength: 60 },
        ),
        (capacity, ops) => {
          const lru = createBoundedLruMap<number, number>(capacity)
          const model: Array<[number, number]> = []
          for (const op of ops) {
            if (op.op === 'set') {
              lru.set(op.key, op.val)
              const idx = model.findIndex(([k]) => k === op.key)
              if (idx !== -1) model.splice(idx, 1)
              else if (model.length >= capacity) model.shift()
              model.push([op.key, op.val])
            } else if (op.op === 'get') {
              const idx = model.findIndex(([k]) => k === op.key)
              const expected = idx === -1 ? undefined : model[idx]![1]
              if (idx !== -1) {
                const [entry] = model.splice(idx, 1)
                model.push(entry!)
              }
              expect(lru.get(op.key)).toBe(expected)
            } else {
              const idx = model.findIndex(([k]) => k === op.key)
              const expected = idx !== -1
              if (idx !== -1) model.splice(idx, 1)
              expect(lru.delete(op.key)).toBe(expected)
            }
            expect(lru.size()).toBe(model.length)
            expect(lru.size()).toBeLessThanOrEqual(capacity)
          }
          expect([...lru.keys()]).toEqual(model.map(([k]) => k))
        },
      ),
    )
  })

  test('property: exact floorDivSigned, ceilDivSigned, and ceilDivNonNegative satisfy Euclidean division bounds', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -1_000_000n, max: 1_000_000n }), fc.bigInt({ min: 1n, max: 100_000n }), (n, d) => {
        const fl = floorDivSigned(n, d)
        const cl = ceilDivSigned(n, d)
        expect(fl * d).toBeLessThanOrEqual(n)
        expect((fl + 1n) * d).toBeGreaterThan(n)
        expect(cl * d).toBeGreaterThanOrEqual(n)
        expect((cl - 1n) * d).toBeLessThan(n)
        if (n >= 0n) {
          expect(ceilDivNonNegative(n, d)).toBe(cl)
        }
      }),
    )
  })

  test('property: compareCodePoint is a strict weak order consistent with UTF-16 code units', () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), fc.string(), (a, b, c) => {
        expect(compareCodePoint(a, a)).toBe(0)
        expect(compareCodePoint(a, b) + compareCodePoint(b, a)).toBe(0)
        if (compareCodePoint(a, b) <= 0 && compareCodePoint(b, c) <= 0) {
          expect(compareCodePoint(a, c)).toBeLessThanOrEqual(0)
        }
      }),
    )
  })

  test('property: parseUtcMillis and newYorkDateFromEpochMillis reject invalid strings and match accountTradingDate', () => {
    expect(parseUtcMillis('not-a-timestamp')).toBeUndefined()
    expect(parseUtcMillisResult('not-a-timestamp')._tag).toBe('Failure')
    fc.assert(
      fc.property(fc.integer({ min: 1_577_836_800_000, max: 1_924_905_600_000 }), (ms) => {
        const iso = new Date(ms).toISOString()
        expect(parseUtcMillis(iso)).toBe(ms)
        expect(newYorkDateFromEpochMillis(ms)).toBe(accountTradingDate(iso))
      }),
    )
  })

  test('property: branded primitives decode canonical representations and round-trip parseUtcInstantMillis', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_577_836_800_000, max: 1_924_905_600_000 }),
        fc.bigInt({ min: -1_000_000_000n, max: 1_000_000_000n }),
        fc.hexaString({ minLength: 64, maxLength: 64 }),
        (ms, signedInt, hex) => {
          const iso = new Date(ms).toISOString()
          const decodedInstant = decodeUtcInstant(iso)
          expect(Result.isSuccess(decodedInstant)).toBe(true)
          if (Result.isSuccess(decodedInstant)) {
            expect(parseUtcInstantMillis(decodedInstant.success)).toBe(ms)
          }
          expect(Result.isSuccess(decodeMicrosString(signedInt.toString()))).toBe(true)
          expect(Result.isSuccess(decodeAtomsString(signedInt.toString()))).toBe(true)
          expect(Result.isSuccess(decodeSha256Hex(hex.toLowerCase()))).toBe(true)
        },
      ),
    )
  })

  test('malformed timestamps fail closed across expiry, eligibility, and wake gates instead of passing NaN comparisons', () => {
    // 1. Entry inference validity window fails closed when completedAt or expiresAt is malformed.
    const malformedReceipt = {
      schemaVersion: 'bayn.jev-evaluation-receipt.v3',
      requestId: 'a'.repeat(64),
      startedAt: '2026-06-01T14:00:00.000Z',
      completedAt: 'not-a-timestamp',
      outcome: { status: JevOutcome.Completed, completion: {} },
      receiptHash: 'b'.repeat(64),
    } as unknown as JevEvaluationReceipt
    const availability = entryInferenceAvailableAt(
      { expiresAt: 'also-invalid', request: { schemaVersion: 'bayn.entry-inference-input.v8' } },
      malformedReceipt,
      Date.UTC(2026, 5, 1, 14, 0, 1),
      'bayn.entry-inference-input.v8',
    )
    expect(Result.isFailure(availability)).toBe(true)

    // 2. Unused entry admission expiry fails closed (expired) when observedAt or window clocks are malformed.
    const cycleStub = {
      schemaVersion: 'bayn.autonomous-cycle.v4',
      createdAt: 'not-a-date',
      window: {
        submissionOpenAt: '2026-06-01T14:00:00.000Z',
        submissionCutoffAt: '2026-06-01T19:00:00.000Z',
      },
      bindings: {},
    } as unknown as Parameters<typeof hasExpiredUnusedEntryAdmission>[0]
    expect(Number.isNaN(unusedEntryExpiresAt(cycleStub))).toBe(true)
    expect(hasExpiredUnusedEntryAdmission(cycleStub, '2026-06-01T14:00:01.000Z')).toBe(true)

    // 3. Crypto fee tier lookup fails closed to null on invalid timestamps.
    expect(effectiveCryptoFeeTier(CryptoFeeTier.Three, 'invalid', '2026-06-01T14:00:00.000Z')).toBeNull()
    expect(effectiveCryptoFeeTier(CryptoFeeTier.Three, '2026-06-01T14:00:00.000Z', 'invalid')).toBeNull()

    // 4. Equity short eligibility fails closed on malformed observedAt timestamps.
    expect(
      equityShortIsEligible(
        {
          schemaVersion: 'bayn.equity-short-eligibility.v1',
          accountId: 'acct-1',
          symbol: 'NVDA',
          accountHash: 'a'.repeat(64),
          configurationHash: 'b'.repeat(64),
          assetHash: 'c'.repeat(64),
          accountObservedAt: 'not-a-timestamp',
          configurationObservedAt: '2026-06-01T14:00:00.000Z',
          assetObservedAt: '2026-06-01T14:00:00.000Z',
          accountActive: true,
          shortingEnabled: true,
          noShorting: false,
          assetActive: true,
          tradable: true,
          marginable: true,
          shortable: true,
          easyToBorrow: true,
        },
        'acct-1',
        'NVDA',
        '2026-06-01T14:00:01.000Z',
      ),
    ).toBe(false)

    // 5. Shared market-data wake fails open to Forward on corrupt nextDueAt instead of staying stuck Suppressed.
    expect(
      decideSharedMarketDataWake(
        {
          active: true,
          nextSequence: 1,
          marketDataWakeSuppressed: true,
          nextDueAt: 'corrupt-timestamp',
        },
        Date.UTC(2026, 5, 1, 14, 0, 0),
      ),
    ).toEqual({ _tag: 'Forward' })
  })
})
