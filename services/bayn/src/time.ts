import { Clock, DateTime, Effect, Option, Result } from 'effect'

import type { UtcInstant } from './schemas'

export type UtcEpochMillisFailure =
  | {
      readonly _tag: 'UtcEpochMillisNotSafeInteger'
      readonly epochMillis: number
    }
  | {
      readonly _tag: 'UtcEpochMillisOutOfRange'
      readonly epochMillis: number
    }

export const utcInstantFromEpochMillisResult = (epochMillis: number): Result.Result<string, UtcEpochMillisFailure> => {
  if (!Number.isSafeInteger(epochMillis)) {
    return Result.fail({ _tag: 'UtcEpochMillisNotSafeInteger', epochMillis })
  }
  return Option.match(DateTime.make(epochMillis), {
    onNone: () => Result.fail({ _tag: 'UtcEpochMillisOutOfRange', epochMillis }),
    onSome: (dateTime) => Result.succeed(DateTime.formatIso(dateTime)),
  })
}

export const utcInstantFromEpochMillis = (epochMillis: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(epochMillis))

export const utcDateFromEpochMillis = (epochMillis: number): string =>
  DateTime.formatIsoDate(DateTime.makeUnsafe(epochMillis))

export const nativeWallClock = 'effect.Clock.currentTimeMillis'

export const currentUtcInstant = Clock.currentTimeMillis.pipe(Effect.map(utcInstantFromEpochMillis))

export const currentUtcDate = Clock.currentTimeMillis.pipe(Effect.map(utcDateFromEpochMillis))

export type UtcInstantParseFailure = {
  readonly _tag: 'InvalidUtcInstant'
  readonly value: string
}

/** Parses an ISO/UTC timestamp into finite epoch milliseconds, returning `undefined` on invalid/NaN inputs. */
export const parseUtcMillis = (value: string): number | undefined => {
  const millis = Date.parse(value)
  return Number.isFinite(millis) ? millis : undefined
}

export const parseUtcMillisResult = (value: string): Result.Result<number, UtcInstantParseFailure> => {
  const millis = parseUtcMillis(value)
  return millis === undefined ? Result.fail({ _tag: 'InvalidUtcInstant', value }) : Result.succeed(millis)
}

/** Parses a boundary-validated branded `UtcInstant` into finite epoch milliseconds, failing closed if forged. */
export const parseUtcInstantMillis = (value: UtcInstant): number => {
  const millis = parseUtcMillis(value)
  if (millis === undefined) {
    throw new RangeError(`Expected a valid canonical UtcInstant, received ${JSON.stringify(value)}`)
  }
  return millis
}

const accountDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** Formats finite epoch milliseconds into a `YYYY-MM-DD` America/New_York calendar date. */
export const newYorkDateFromEpochMillis = (epochMillis: number): string =>
  accountDateFormatter.format(new Date(epochMillis))

/** Formats a UTC timestamp string into its `YYYY-MM-DD` America/New_York calendar date. */
export const accountTradingDate = (observedAt: string): string => accountDateFormatter.format(new Date(observedAt))
