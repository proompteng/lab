import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'

import { compareCodePoint } from './compare'
import { ceilDivNonNegative, ceilDivSigned, floorDivSigned } from './fixed-point'
import { createBoundedLruMap } from './lru'
import { accountTradingDate, newYorkDateFromEpochMillis, parseUtcMillis, parseUtcMillisResult } from './time'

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
})
