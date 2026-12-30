import { describe, expect, test } from 'bun:test'

import { DateTime, Option, Result, Schema } from 'effect'

import {
  AccountIdSchema,
  AtomsStringSchema,
  CycleIdSchema,
  IsoDateBrandSchema,
  IsoDateSchema,
  MicrosStringSchema,
  Sha256HexSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  SymbolIdSchema,
  UtcDatabaseInstantSchema,
  UtcInstantBrandSchema,
  UtcInstantSchema,
  UtcOrderTimestampSchema,
  UtcSourceTimestampSchema,
  decodeAccountId,
  decodeAtomsString,
  decodeCycleId,
  decodeIsoDateBrand,
  decodeMicrosString,
  decodeSha256Hex,
  decodeSymbolId,
  decodeUtcInstant,
  isAccountId,
  isAtomsString,
  isCycleId,
  isIsoDate,
  isIsoDateBrand,
  isMicrosString,
  isSha256,
  isSha256Hex,
  isStrictNonEmptyString,
  isSymbolId,
  isUtcInstant,
  isUtcInstantBrand,
  isUtcOrderTimestamp,
  isUtcSourceTimestamp,
  strictParseOptions,
  type AccountId,
  type AtomsString,
  type CycleId,
  type IsoDateBrand,
  type MicrosString,
  type Sha256Hex,
  type SymbolId,
  type UtcInstant,
} from './schemas'
import { parseUtcInstantMillis } from './time'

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

  test('branded domain primitive schemas validate boundaries and preserve nominal distinction', () => {
    const hash = '0123456789abcdef'.repeat(4)

    const symbol = decodeSymbolId('NVDA')
    expect(Result.isSuccess(symbol)).toBe(true)
    expect(isSymbolId('BTC/USD')).toBe(true)
    expect(isSymbolId('BTCUSD')).toBe(false)
    expect(Result.isFailure(decodeSymbolId('nvda'))).toBe(true)

    const account = decodeAccountId('paper-account-1')
    expect(Result.isSuccess(account)).toBe(true)
    expect(isAccountId(' paper-account-1')).toBe(false)
    expect(Result.isFailure(decodeAccountId(''))).toBe(true)

    const cycle = decodeCycleId(hash)
    expect(Result.isSuccess(cycle)).toBe(true)
    expect(isCycleId(hash)).toBe(true)
    expect(Result.isFailure(decodeCycleId('not-a-hash'))).toBe(true)

    const sha = decodeSha256Hex(hash)
    expect(Result.isSuccess(sha)).toBe(true)
    expect(isSha256Hex(hash)).toBe(true)
    expect(Result.isFailure(decodeSha256Hex(hash.toUpperCase()))).toBe(true)

    const instant = decodeUtcInstant('2026-11-17T15:00:00.123Z')
    expect(Result.isSuccess(instant)).toBe(true)
    expect(isUtcInstantBrand('2026-11-17T15:00:00.123Z')).toBe(true)
    expect(Result.isFailure(decodeUtcInstant('2026-11-17T15:00:00Z'))).toBe(true)
    if (Result.isSuccess(instant)) {
      expect(parseUtcInstantMillis(instant.success)).toBe(Date.UTC(2026, 10, 17, 15, 0, 0, 123))
    }
    expect(() => parseUtcInstantMillis('not-a-date' as UtcInstant)).toThrow(RangeError)

    const isoDate = decodeIsoDateBrand('2026-11-17')
    expect(Result.isSuccess(isoDate)).toBe(true)
    expect(isIsoDateBrand('2024-02-29')).toBe(true)
    expect(Result.isFailure(decodeIsoDateBrand('2025-02-29'))).toBe(true)

    const micros = decodeMicrosString('-1250000')
    expect(Result.isSuccess(micros)).toBe(true)
    expect(isMicrosString('0')).toBe(true)
    expect(Result.isFailure(decodeMicrosString('-0'))).toBe(true)
    expect(Result.isFailure(decodeMicrosString('01'))).toBe(true)

    const atoms = decodeAtomsString('100000000')
    expect(Result.isSuccess(atoms)).toBe(true)
    expect(isAtomsString('-42')).toBe(true)
    expect(Result.isFailure(decodeAtomsString('1.5'))).toBe(true)

    // Verify Schema.brand produces nominal distinct types (assignable to string, not interchangeable).
    const acceptsSymbol = (value: SymbolId): string => value
    const acceptsAccount = (value: AccountId): string => value
    const acceptsCycle = (value: CycleId): string => value
    const acceptsSha = (value: Sha256Hex): string => value
    const acceptsInstant = (value: UtcInstant): string => value
    const acceptsDate = (value: IsoDateBrand): string => value
    const acceptsMicros = (value: MicrosString): string => value
    const acceptsAtoms = (value: AtomsString): string => value

    if (
      Result.isSuccess(symbol) &&
      Result.isSuccess(account) &&
      Result.isSuccess(cycle) &&
      Result.isSuccess(sha) &&
      Result.isSuccess(instant) &&
      Result.isSuccess(isoDate) &&
      Result.isSuccess(micros) &&
      Result.isSuccess(atoms)
    ) {
      expect(acceptsSymbol(symbol.success)).toBe('NVDA')
      expect(acceptsAccount(account.success)).toBe('paper-account-1')
      expect(acceptsCycle(cycle.success)).toBe(hash)
      expect(acceptsSha(sha.success)).toBe(hash)
      expect(acceptsInstant(instant.success)).toBe('2026-11-17T15:00:00.123Z')
      expect(acceptsDate(isoDate.success)).toBe('2026-11-17')
      expect(acceptsMicros(micros.success)).toBe('-1250000')
      expect(acceptsAtoms(atoms.success)).toBe('100000000')
      // @ts-expect-error CycleId cannot be passed where Sha256Hex is expected
      void (() => acceptsSha(cycle.success))
      // @ts-expect-error MicrosString cannot be passed where AtomsString is expected
      void (() => acceptsAtoms(micros.success))
      // @ts-expect-error SymbolId cannot be passed where AccountId is expected
      void (() => acceptsAccount(symbol.success))
      // @ts-expect-error UtcInstant cannot be passed where IsoDateBrand is expected
      void (() => acceptsDate(instant.success))
    }

    expect(Schema.is(SymbolIdSchema)('AAPL')).toBe(true)
    expect(Schema.is(AccountIdSchema)('acct-1')).toBe(true)
    expect(Schema.is(CycleIdSchema)(hash)).toBe(true)
    expect(Schema.is(Sha256HexSchema)(hash)).toBe(true)
    expect(Schema.is(UtcInstantBrandSchema)('2026-11-17T15:00:00.000Z')).toBe(true)
    expect(Schema.is(IsoDateBrandSchema)('2026-11-17')).toBe(true)
    expect(Schema.is(MicrosStringSchema)('0')).toBe(true)
    expect(Schema.is(AtomsStringSchema)('0')).toBe(true)
  })
})
