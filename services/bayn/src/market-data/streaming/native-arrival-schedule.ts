import { Result, Schema, SchemaTransformation } from 'effect'

import { UtcInstantSchema } from '../../schemas'

/** Concretely bounds any single capture window to at most 24 hours (no continuous multi-day dump). */
export const maximumNativeArrivalCaptureWindowDurationMs = 86_400_000

export const maximumNativeArrivalCaptureWindowCount = 366

/** Caps individual timer sleeps well below Node's 32-bit setTimeout limit (~24.85 days). */
export const maximumNativeArrivalScheduleSleepMs = 21_600_000

export const NativeArrivalCaptureWindowSchema = Schema.Struct({
  startAt: UtcInstantSchema,
  until: UtcInstantSchema,
})

export type NativeArrivalCaptureWindow = typeof NativeArrivalCaptureWindowSchema.Type

export interface ResolvedNativeArrivalCaptureWindow {
  readonly startAt?: string | undefined
  readonly until: string
  readonly startMs: number | undefined
  readonly untilMs: number
}

export const validateNativeArrivalCaptureWindows = (
  windows: readonly NativeArrivalCaptureWindow[],
): Result.Result<readonly ResolvedNativeArrivalCaptureWindow[], string> => {
  if (windows.length === 0) {
    return Result.fail('Native arrival capture windows must include at least one bounded UTC interval')
  }
  if (windows.length > maximumNativeArrivalCaptureWindowCount) {
    return Result.fail(
      `Native arrival capture windows cannot exceed ${maximumNativeArrivalCaptureWindowCount} intervals`,
    )
  }
  const resolved: ResolvedNativeArrivalCaptureWindow[] = []
  let previousUntilMs: number | undefined
  for (const window of windows) {
    if (!Schema.is(UtcInstantSchema)(window.startAt) || !Schema.is(UtcInstantSchema)(window.until)) {
      return Result.fail(
        'Native arrival capture windows must use canonical UTC instants (YYYY-MM-DDTHH:mm:ss.sssZ/YYYY-MM-DDTHH:mm:ss.sssZ)',
      )
    }
    const startMs = Date.parse(window.startAt)
    const untilMs = Date.parse(window.until)
    if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(untilMs) || untilMs <= startMs) {
      return Result.fail(`Native arrival capture window end must follow start: ${window.startAt}/${window.until}`)
    }
    if (untilMs - startMs > maximumNativeArrivalCaptureWindowDurationMs) {
      return Result.fail(
        `Native arrival capture window exceeds the 24-hour single-window limit: ${window.startAt}/${window.until}`,
      )
    }
    if (previousUntilMs !== undefined && startMs <= previousUntilMs) {
      return Result.fail(
        `Native arrival capture windows must be strictly ordered and disjoint: ${window.startAt}/${window.until}`,
      )
    }
    resolved.push({ startAt: window.startAt, until: window.until, startMs, untilMs })
    previousUntilMs = untilMs
  }
  return Result.succeed(resolved)
}

export const parseNativeArrivalCaptureWindows = (
  raw: string,
): Result.Result<readonly NativeArrivalCaptureWindow[], string> => {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return Result.fail('Native arrival capture windows must be non-empty comma-separated startAt/until UTC intervals')
  }
  const entries = trimmed.split(',')
  const windows: NativeArrivalCaptureWindow[] = []
  for (const entry of entries) {
    const normalized = entry.trim()
    if (normalized.length === 0) {
      return Result.fail('Native arrival capture windows cannot contain empty entries')
    }
    const parts = normalized.split('/')
    const startAt = parts[0]
    const until = parts[1]
    if (parts.length !== 2 || startAt === undefined || until === undefined) {
      return Result.fail(
        `Native arrival capture window must have the form <startAt>/<until> in canonical UTC: ${normalized}`,
      )
    }
    windows.push({ startAt, until })
  }
  return Result.map(validateNativeArrivalCaptureWindows(windows), (resolved) =>
    resolved.map((window) => ({ startAt: window.startAt!, until: window.until })),
  )
}

export const NativeArrivalCaptureWindowsEnvSchema = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((value) => Result.isSuccess(parseNativeArrivalCaptureWindows(value)), {
      title: 'NativeArrivalCaptureWindowsEnv',
      description:
        'Comma-separated canonical UTC capture windows (<startAt>/<until>), strictly ordered, disjoint, and <= 24h each',
    }),
  ),
  Schema.decodeTo(
    Schema.Array(NativeArrivalCaptureWindowSchema).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(maximumNativeArrivalCaptureWindowCount),
    ),
    SchemaTransformation.transform<readonly NativeArrivalCaptureWindow[], string>({
      decode: (value) => Result.getOrThrow(parseNativeArrivalCaptureWindows(value)),
      encode: (windows) => windows.map((window) => `${window.startAt}/${window.until}`).join(','),
    }),
  ),
)

export const resolveNativeArrivalCaptureWindows = (input: {
  readonly until?: string | undefined
  readonly windows?: readonly NativeArrivalCaptureWindow[] | undefined
}): Result.Result<readonly ResolvedNativeArrivalCaptureWindow[] | undefined, string> => {
  if (input.until !== undefined && input.windows !== undefined) {
    return Result.fail(
      'Native arrival capture cannot combine BAYN_NATIVE_ARRIVAL_CAPTURE_UNTIL with BAYN_NATIVE_ARRIVAL_CAPTURE_WINDOWS',
    )
  }
  if (input.until !== undefined) {
    if (!Schema.is(UtcInstantSchema)(input.until)) {
      return Result.fail('Native arrival capture end boundary must be a canonical UTC instant')
    }
    const untilMs = Date.parse(input.until)
    if (!Number.isSafeInteger(untilMs)) {
      return Result.fail('Native arrival capture end boundary must be a canonical UTC instant')
    }
    return Result.succeed([{ until: input.until, startMs: undefined, untilMs }])
  }
  if (input.windows !== undefined) {
    return validateNativeArrivalCaptureWindows(input.windows)
  }
  return Result.succeed(undefined)
}

export const activeNativeArrivalCaptureWindow = <
  W extends { readonly startMs?: number | undefined; readonly untilMs: number },
>(
  windows: readonly W[],
  nowMs: number,
): W | undefined =>
  windows.find((window) => (window.startMs === undefined || nowMs >= window.startMs) && nowMs < window.untilMs)

export const nextNativeArrivalCaptureWindow = <
  W extends { readonly startMs?: number | undefined; readonly untilMs: number },
>(
  windows: readonly W[],
  nowMs: number,
): W | undefined => windows.find((window) => window.startMs !== undefined && nowMs < window.startMs)

export const hasRemainingNativeArrivalCaptureWindows = (
  windows: readonly { readonly untilMs: number }[] | undefined,
  nowMs: number,
): boolean => windows === undefined || windows.some((window) => nowMs < window.untilMs)
