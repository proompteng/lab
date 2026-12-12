import { describe, expect, test } from 'bun:test'

import { DateTime, Option, Result, Schema } from 'effect'

import {
  IsoDateSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UtcDatabaseInstantSchema,
  UtcInstantSchema,
  UtcOrderTimestampSchema,
  UtcSourceTimestampSchema,
  isIsoDate,
  isSha256,
  isStrictNonEmptyString,
  isUtcInstant,
  isUtcOrderTimestamp,
  isUtcSourceTimestamp,
  strictParseOptions,
} from './schemas'

const referenceIsoDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = DateTime.make(`${value}T00:00:00.000Z`)
  return Option.isSome(parsed) && DateTime.formatIso(parsed.value).slice(0, 10) === value
}

const referenceUtcInstant = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false
  const parsed = DateTime.make(value)
  return Option.isSome(parsed) && DateTime.formatIso(parsed.value) === value
}

const referenceUtcOrderTimestamp = (value: string): boolean => {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{9})Z$/.exec(value)
  if (match === null) return false
  const seconds = match[1]
  const fractional = match[2]
  if (seconds === undefined || fractional === undefined) return false
  const parsed = DateTime.make(`${seconds}.${fractional.slice(0, 3)}Z`)
  return Option.isSome(parsed) && DateTime.formatIso(parsed.value).slice(0, 19) === seconds
}

const referenceUtcSourceTimestamp = (value: string): boolean => {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value)
  if (match === null) return false
  const seconds = match[1]
  if (seconds === undefined) return false
  const parsed = DateTime.make(`${seconds}.000Z`)
  return Option.isSome(parsed) && DateTime.formatIso(parsed.value).slice(0, 19) === seconds
}

describe('timestamp and string fast validators', () => {
  test('matches DateTime reference across leap years, month ends, and edge boundaries', () => {
    const dates = [
      '0000-01-01',
      '0000-02-29',
      '0001-02-29',
      '1900-02-28',
      '1900-02-29',
      '1999-12-31',
      '2000-02-29',
      '2000-02-30',
      '2024-02-29',
      '2025-02-29',
      '2026-04-30',
      '2026-04-31',
      '2026-06-31',
      '2026-09-31',
      '2026-11-31',
      '2026-00-10',
      '2026-13-01',
      '2026-01-00',
      '2026-01-32',
      '2100-02-29',
      '2400-02-29',
      '9999-12-31',
      '2026-1-01',
      '2026/01/01',
      ' 2026-01-01',
      '2026-01-01 ',
      '',
    ]
    for (const date of dates) {
      const expected = referenceIsoDate(date)
      expect(isIsoDate(date)).toBe(expected)
      expect(Result.isSuccess(Schema.decodeUnknownResult(IsoDateSchema, strictParseOptions)(date))).toBe(expected)
    }

    const instants = [
      '0000-01-01T00:00:00.000Z',
      '2024-02-29T23:59:59.999Z',
      '2025-02-29T12:00:00.000Z',
      '1900-02-29T00:00:00.000Z',
      '2000-02-29T00:00:00.000Z',
      '2026-11-17T24:00:00.000Z',
      '2026-11-17T23:60:00.000Z',
      '2026-11-17T23:59:60.000Z',
      '2026-11-17 15:00:00.000Z',
      '2026-11-17T15:00:00Z',
      '2026-11-17T15:00:00.00Z',
      '2026-11-17T15:00:00.0000Z',
      '2026-11-17T15:00:00.000+00:00',
      '9999-12-31T23:59:59.999Z',
    ]
    for (const instant of instants) {
      const expected = referenceUtcInstant(instant)
      expect(isUtcInstant(instant)).toBe(expected)
      expect(Result.isSuccess(Schema.decodeUnknownResult(UtcInstantSchema, strictParseOptions)(instant))).toBe(expected)
    }

    const orderTimestamps = [
      '2024-02-29T23:59:59.123456789Z',
      '2025-02-29T23:59:59.123456789Z',
      '2026-11-17T15:00:00.000000000Z',
      '2026-11-17T15:00:00.00000000Z',
      '2026-11-17T15:00:00.0000000000Z',
      '2026-11-17T24:00:00.000000000Z',
      '2026-11-17T15:00:00.12345a789Z',
    ]
    for (const timestamp of orderTimestamps) {
      const expected = referenceUtcOrderTimestamp(timestamp)
      expect(isUtcOrderTimestamp(timestamp)).toBe(expected)
      expect(Result.isSuccess(Schema.decodeUnknownResult(UtcOrderTimestampSchema, strictParseOptions)(timestamp))).toBe(
        expected,
      )
    }

    const sourceTimestamps = [
      '2026-11-17T15:00:00Z',
      '2026-11-17T15:00:00.Z',
      '2026-11-17T15:00:00.1Z',
      '2026-11-17T15:00:00.123Z',
      '2026-11-17T15:00:00.123456Z',
      '2026-11-17T15:00:00.123456789Z',
      '2026-11-17T15:00:00.1234567890Z',
      '2025-02-29T15:00:00Z',
      '2024-02-29T15:00:00.5Z',
      '2026-11-17T15:00:60.0Z',
    ]
    for (const timestamp of sourceTimestamps) {
      const expected = referenceUtcSourceTimestamp(timestamp)
      expect(isUtcSourceTimestamp(timestamp)).toBe(expected)
      expect(
        Result.isSuccess(Schema.decodeUnknownResult(UtcSourceTimestampSchema, strictParseOptions)(timestamp)),
      ).toBe(expected)
    }

    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(UtcDatabaseInstantSchema, strictParseOptions)('2026-11-17T15:00:00.123Z'),
      ),
    ).toBe(true)
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(UtcDatabaseInstantSchema, strictParseOptions)('2026-11-17T15:00:00.123456Z'),
      ),
    ).toBe(true)
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(UtcDatabaseInstantSchema, strictParseOptions)('2025-02-29T15:00:00.123456Z'),
      ),
    ).toBe(false)
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(UtcDatabaseInstantSchema, strictParseOptions)('2026-11-17T15:00:00.12345Z'),
      ),
    ).toBe(false)
  })

  test('isStrictNonEmptyString and isSha256 match their schemas', () => {
    for (const value of ['', ' ', ' a', 'a ', 'ok', '\ud800', 'valid-\u{1F600}']) {
      expect(isStrictNonEmptyString(value)).toBe(
        Result.isSuccess(Schema.decodeUnknownResult(StrictNonEmptyStringSchema, strictParseOptions)(value)),
      )
    }
    for (const value of [
      'a'.repeat(64),
      '0123456789abcdef'.repeat(4),
      'A'.repeat(64),
      'a'.repeat(63),
      'g'.repeat(64),
    ]) {
      expect(isSha256(value)).toBe(
        Result.isSuccess(Schema.decodeUnknownResult(Sha256Schema, strictParseOptions)(value)),
      )
    }
  })
})
