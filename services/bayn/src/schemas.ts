import { Schema } from 'effect'

import { InstrumentSymbolSchema } from './instruments'

export const strictParseOptions = { onExcessProperty: 'error' } as const

const daysInMonth = (year: number, month: number): number => {
  switch (month) {
    case 2:
      return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28
    case 4:
    case 6:
    case 9:
    case 11:
      return 30
    default:
      return 31
  }
}

const digit = (value: string, index: number): number => value.charCodeAt(index) - 48

const parse2Digits = (value: string, offset: number): number => {
  const tens = digit(value, offset)
  const ones = digit(value, offset + 1)
  return tens >= 0 && tens <= 9 && ones >= 0 && ones <= 9 ? tens * 10 + ones : -1
}

const parse4Digits = (value: string, offset: number): number => {
  const high = parse2Digits(value, offset)
  const low = parse2Digits(value, offset + 2)
  return high >= 0 && low >= 0 ? high * 100 + low : -1
}

const hasValidDatePrefix = (value: string): boolean => {
  if (value.charCodeAt(4) !== 45 || value.charCodeAt(7) !== 45) return false
  const year = parse4Digits(value, 0)
  const month = parse2Digits(value, 5)
  const day = parse2Digits(value, 8)
  return year >= 0 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
}

const hasValidDateTimePrefix = (value: string): boolean => {
  if (
    !hasValidDatePrefix(value) ||
    value.charCodeAt(10) !== 84 ||
    value.charCodeAt(13) !== 58 ||
    value.charCodeAt(16) !== 58
  ) {
    return false
  }
  const hour = parse2Digits(value, 11)
  const minute = parse2Digits(value, 14)
  const second = parse2Digits(value, 17)
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59
}

const hasAsciiDigits = (value: string, start: number, end: number): boolean => {
  for (let index = start; index < end; index++) {
    const code = value.charCodeAt(index)
    if (code < 48 || code > 57) return false
  }
  return true
}

export const isIsoDate = (value: string): value is `${number}-${number}-${number}` =>
  value.length === 10 && hasValidDatePrefix(value)

export const isUtcInstant = (value: string): boolean =>
  value.length === 24 &&
  value.charCodeAt(19) === 46 &&
  value.charCodeAt(23) === 90 &&
  hasValidDateTimePrefix(value) &&
  hasAsciiDigits(value, 20, 23)

export const isUtcOrderTimestamp = (value: string): boolean =>
  value.length === 30 &&
  value.charCodeAt(19) === 46 &&
  value.charCodeAt(29) === 90 &&
  hasValidDateTimePrefix(value) &&
  hasAsciiDigits(value, 20, 29)

export const isUtcSourceTimestamp = (value: string): boolean => {
  const length = value.length
  if (length < 20 || length > 30 || value.charCodeAt(length - 1) !== 90) return false
  if (!hasValidDateTimePrefix(value)) return false
  if (length === 20) return true
  return length >= 22 && value.charCodeAt(19) === 46 && hasAsciiDigits(value, 20, length - 1)
}

export const isStrictNonEmptyString = (value: string): boolean =>
  value.length > 0 && value.trim() === value && value.isWellFormed()

const sha256Pattern = /^[a-f0-9]{64}$/

export const isSha256 = (value: string): boolean => sha256Pattern.test(value)

export const isCanonicalUnsignedIntString = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  const len = value.length
  if (len === 0) return false
  const first = value.charCodeAt(0)
  if (first === 48) return len === 1
  if (first < 49 || first > 57) return false
  for (let i = 1; i < len; i++) {
    const code = value.charCodeAt(i)
    if (code < 48 || code > 57) return false
  }
  return true
}

export const compareCanonicalUnsignedInt = (left: string, right: string): number => {
  if (left === right) return 0
  if (left.length !== right.length) return left.length < right.length ? -1 : 1
  return left < right ? -1 : 1
}

export const StrictNonEmptyStringSchema = Schema.String.check(
  Schema.makeFilter((value: string) => value.length > 0 && value.trim() === value, {
    expected: 'a non-empty string without surrounding whitespace',
  }),
  Schema.makeFilter((value: string) => value.isWellFormed(), {
    expected: 'a well-formed Unicode string',
  }),
)
export const TrimmedNonEmptyStringSchema = Schema.Trim.check(Schema.isMinLength(1))
export const IsoDateSchema = Schema.String.pipe(Schema.refine(isIsoDate, { expected: 'a valid ISO date (YYYY-MM-DD)' }))
export type IsoDate = typeof IsoDateSchema.Type
export const UtcInstantSchema = Schema.String.check(
  Schema.makeFilter(isUtcInstant, { expected: 'a canonical UTC instant (YYYY-MM-DDTHH:mm:ss.sssZ)' }),
)
/** PostgreSQL identity timestamps retain microseconds; exact millisecond values keep their historical encoding. */
export const UtcDatabaseInstantSchema = Schema.String.check(
  Schema.makeFilter(
    (value: string) =>
      isUtcInstant(value) ||
      (value.length === 27 &&
        value.charCodeAt(19) === 46 &&
        value.charCodeAt(26) === 90 &&
        hasValidDateTimePrefix(value) &&
        hasAsciiDigits(value, 20, 26)),
    { expected: 'a valid UTC database instant with three or six fractional digits' },
  ),
)
export const UtcOrderTimestampSchema = Schema.String.check(
  Schema.makeFilter(isUtcOrderTimestamp, {
    expected: 'a canonical UTC ordering timestamp (YYYY-MM-DDTHH:mm:ss.nnnnnnnnnZ)',
  }),
)
export const UtcSourceTimestampSchema = Schema.String.check(
  Schema.makeFilter(isUtcSourceTimestamp, {
    expected: 'a valid UTC source timestamp with up to nine fractional digits',
  }),
)
export const Sha256Schema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
export const ImageDigestSchema = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/))
export const ImageRepositorySchema = Schema.String.check(Schema.isPattern(/^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+$/))
export const SourceRevisionSchema = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/))
export const GitSourceRevisionSchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))
export const UniverseIdSchema = Schema.Literal('cross-asset-taa-v1')
export { InstrumentSymbolSchema as SymbolSchema }
// The upstream Signal row contract historically accepts one fewer trailing character than Bayn's domain contract.
export const SignalRowSymbolSchema = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9.-]{0,14}$/))
export const PositiveIntegerSchema = Schema.Int.check(Schema.isGreaterThan(0))
export const NonNegativeIntegerSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const PositiveFiniteSchema = Schema.Finite.check(Schema.isGreaterThan(0))
export const NonNegativeFiniteSchema = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
export const UnitIntervalSchema = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
export const DigitsSchema = Schema.String.check(Schema.isPattern(/^\d+$/))
export const UnsignedMicrosSchema = Schema.String.check(Schema.isPattern(/^(?:0|[1-9][0-9]*)$/))
export const PositiveMicrosSchema = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/))
export const SignedMicrosSchema = Schema.String.check(Schema.isPattern(/^-?\d+$/))

const CanonicalSignedIntegerSchema = Schema.String.check(Schema.isPattern(/^(?:0|-?[1-9][0-9]*)$/))

/**
 * Opt-in branded domain primitives built with Effect v4 `Schema.brand(...)`.
 * Existing unbranded string schemas (including `IsoDate`) stay compatible with
 * existing contracts and fixtures; domain boundaries can adopt these nominal
 * types incrementally via their decoders and guards.
 */
export const SymbolIdSchema = InstrumentSymbolSchema.pipe(Schema.brand('SymbolId'))
export type SymbolId = typeof SymbolIdSchema.Type

export const AccountIdSchema = StrictNonEmptyStringSchema.pipe(Schema.brand('AccountId'))
export type AccountId = typeof AccountIdSchema.Type

export const CycleIdSchema = Sha256Schema.pipe(Schema.brand('CycleId'))
export type CycleId = typeof CycleIdSchema.Type

export const Sha256HexSchema = Sha256Schema.pipe(Schema.brand('Sha256Hex'))
export type Sha256Hex = typeof Sha256HexSchema.Type

export const UtcInstantBrandSchema = UtcInstantSchema.pipe(Schema.brand('UtcInstant'))
export type UtcInstant = typeof UtcInstantBrandSchema.Type

export const IsoDateBrandSchema = IsoDateSchema.pipe(Schema.brand('IsoDate'))
export type IsoDateBrand = typeof IsoDateBrandSchema.Type

export const MicrosStringSchema = CanonicalSignedIntegerSchema.pipe(Schema.brand('MicrosString'))
export type MicrosString = typeof MicrosStringSchema.Type

export const AtomsStringSchema = CanonicalSignedIntegerSchema.pipe(Schema.brand('AtomsString'))
export type AtomsString = typeof AtomsStringSchema.Type

export const decodeSymbolId = Schema.decodeUnknownResult(SymbolIdSchema, strictParseOptions)
export const decodeAccountId = Schema.decodeUnknownResult(AccountIdSchema, strictParseOptions)
export const decodeCycleId = Schema.decodeUnknownResult(CycleIdSchema, strictParseOptions)
export const decodeSha256Hex = Schema.decodeUnknownResult(Sha256HexSchema, strictParseOptions)
export const decodeUtcInstant = Schema.decodeUnknownResult(UtcInstantBrandSchema, strictParseOptions)
export const decodeIsoDateBrand = Schema.decodeUnknownResult(IsoDateBrandSchema, strictParseOptions)
export const decodeMicrosString = Schema.decodeUnknownResult(MicrosStringSchema, strictParseOptions)
export const decodeAtomsString = Schema.decodeUnknownResult(AtomsStringSchema, strictParseOptions)

export const isSymbolId = Schema.is(SymbolIdSchema)
export const isAccountId = Schema.is(AccountIdSchema)
export const isCycleId = Schema.is(CycleIdSchema)
export const isSha256Hex = Schema.is(Sha256HexSchema)
export const isUtcInstantBrand = Schema.is(UtcInstantBrandSchema)
export const isIsoDateBrand = Schema.is(IsoDateBrandSchema)
export const isMicrosString = Schema.is(MicrosStringSchema)
export const isAtomsString = Schema.is(AtomsStringSchema)
