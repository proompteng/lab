import { expect, test } from 'bun:test'
import { equityClockSession } from '../../equity-hours'
import {
  compareIntradayInstants,
  intradayAgeNanos,
  intradayEquityClockSession,
  intradayInstantNanos,
  isCanonicalIntradaySecond,
} from './time'

test('canonical timestamps retain exact nanoseconds across epoch, calendar and precision boundaries', () => {
  const seconds = [
    '0001-01-01T00:00:00',
    '1969-12-31T23:59:59',
    '1970-01-01T00:00:00',
    '2024-02-29T23:59:59',
    '2024-03-01T00:00:00',
    '2026-09-11T19:59:59',
    '9999-12-31T23:59:59',
  ]
  const instants = seconds.flatMap((second) => {
    const start = BigInt(Date.parse(`${second}.000Z`)) * 1_000_000n
    return [0, 1, 999, 999_999, 1_000_000, 123_456_789, 999_999_999]
      .map((nanos) => ({
        text: `${second}.${String(nanos).padStart(9, '0')}Z`,
        expected: start + BigInt(nanos),
      }))
      .concat(
        [0, 1, 123, 999].map((millis) => ({
          text: `${second}.${String(millis).padStart(3, '0')}Z`,
          expected: start + BigInt(millis) * 1_000_000n,
        })),
      )
      .concat([{ text: `${second}Z`, expected: start }])
  })
  for (const left of instants) {
    expect(intradayInstantNanos(left.text)).toBe(left.expected)
    for (const right of instants) {
      expect(compareIntradayInstants(left.text, right.text)).toBe(
        left.expected < right.expected ? -1 : left.expected > right.expected ? 1 : 0,
      )
      expect(intradayAgeNanos(left.text, right.text)).toBe(left.expected - right.expected)
    }
  }
  for (let second = 0; second < 1000; second++) {
    const text = new Date(second * 1000).toISOString()
    expect(intradayInstantNanos(text)).toBe(BigInt(second) * 1_000_000_000n)
  }
  for (const instant of instants) expect(intradayInstantNanos(instant.text)).toBe(instant.expected)
})

test('timestamp reuse preserves normalization rejection and both sides of the equity session boundary', () => {
  // Date.parse normalizes impossible dates, but the raw transport contract rejects them.
  expect(intradayInstantNanos('2026-02-30T14:00:00.000Z')).toBe(intradayInstantNanos('2026-03-02T14:00:00.000Z'))
  expect(isCanonicalIntradaySecond('2026-02-30T14:00:00')).toBe(false)
  expect(isCanonicalIntradaySecond('2026-03-02T14:00:00')).toBe(true)
  for (const stamp of [
    '2026-03-06T14:29:59.999999999Z',
    '2026-03-06T14:30:00.000Z',
    '2026-03-09T13:29:59.999999999Z',
    '2026-03-09T13:30:00.000000000Z',
    '2026-03-09T20:00:00.000000000Z',
    '2026-03-09T21:00:00.000Z',
  ]) {
    const session = equityClockSession(stamp)
    expect(intradayEquityClockSession(stamp)).toBe(session)
    expect(intradayEquityClockSession(stamp)).toBe(session)
  }
})

test('fractional quote times share the UTC second without crossing session or offset boundaries', () => {
  for (const [second, session] of [
    ['2026-03-06T14:29:59', 'pre'],
    ['2026-03-06T14:30:00', 'regular'],
    ['2026-03-09T13:29:59', 'pre'],
    ['2026-03-09T13:30:00', 'regular'],
    ['2026-03-09T19:59:59', 'regular'],
    ['2026-03-09T20:00:00', 'post'],
    ['2026-03-09T21:00:00', null],
  ] as const) {
    for (const fraction of ['.000000001', '.123', '.999999999', '']) {
      expect(intradayEquityClockSession(`${second}${fraction}Z`)).toBe(session)
    }
  }
  expect(intradayEquityClockSession('2026-03-09T13:29:59.123-04:00')).toBe('regular')
  expect(() => intradayEquityClockSession('2026-03-09T13:29:59.invalidZ')).toThrow()
  expect(intradayEquityClockSession('2026-03-09T13:29:59.123Z')).toBe('pre')
})
