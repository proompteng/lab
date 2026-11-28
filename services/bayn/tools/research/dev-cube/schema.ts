import { Data, Redacted, Result, Schema } from 'effect'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveFiniteSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
} from '@/src/schemas'
import { splits as noiseSplits } from '@/tools/noise-area-study-replay'

export const canonicalDevSplits = Object.freeze({
  train: noiseSplits.train,
  validation: noiseSplits.validation,
} as const)

export const CANONICAL_DEV_CUTOFF = noiseSplits.validation.last
export const EXCLUDED_HOLDOUT_START = noiseSplits.holdout.first

export enum CubeSchemaVersion {
  V1 = 'bayn.colab-dev-cube.v1',
}

export enum CubeFormat {
  JsonlGz = 'jsonl.gz',
  CsvGz = 'csv.gz',
}

export enum CubeFileKind {
  Calendar = 'calendar',
  DailyBars = 'daily_bars',
  IntradayBars = 'intraday_bars',
  BaselineReturns = 'baseline_returns',
}

export enum BaselineSeries {
  B0 = 'B0',
  F4 = 'F4',
  O1 = 'O1',
}

export enum CubeExportErrorReason {
  InvalidCliArgs = 'invalid-cli-args',
  InvalidCutoff = 'invalid-cutoff',
  CutoffExceedsCanonical = 'cutoff-exceeds-canonical',
  HoldoutLeakageDetected = 'holdout-leakage-detected',
  InvalidRowData = 'invalid-row-data',
  DuplicateRow = 'duplicate-row',
  EmptyDataset = 'empty-dataset',
  MissingBaselines = 'missing-baselines',
  ArchiveReadFailed = 'archive-read-failed',
  WriteFailed = 'write-failed',
  GitRevisionFailed = 'git-revision-failed',
}

export class DevCubeExportError extends Data.TaggedError('DevCubeExportError')<{
  readonly reason: CubeExportErrorReason
  readonly message: string
  readonly date?: string
  readonly devCutoff?: string
  readonly cause?: Redacted.Redacted<unknown>
}> {}

export const CubeSchemaVersionSchema = Schema.Enum(CubeSchemaVersion)
export const CubeFormatSchema = Schema.Enum(CubeFormat)
export const CubeFileKindSchema = Schema.Enum(CubeFileKind)
export const BaselineSeriesSchema = Schema.Enum(BaselineSeries)
export const CubeExportErrorReasonSchema = Schema.Enum(CubeExportErrorReason)

const DailyBarRowSchema = Schema.Struct({
  date: IsoDateSchema,
  symbol: StrictNonEmptyStringSchema,
  open: PositiveFiniteSchema,
  high: PositiveFiniteSchema,
  low: PositiveFiniteSchema,
  close: PositiveFiniteSchema,
  volume: NonNegativeIntegerSchema,
  vwap: PositiveFiniteSchema,
})

const IntradayBarRowSchema = Schema.Struct({
  date: IsoDateSchema,
  symbol: StrictNonEmptyStringSchema,
  slot: NonNegativeIntegerSchema,
  open: PositiveFiniteSchema,
  high: PositiveFiniteSchema,
  low: PositiveFiniteSchema,
  close: PositiveFiniteSchema,
  volume: NonNegativeIntegerSchema,
  vwap: PositiveFiniteSchema,
})

const BaselineReturnRowSchema = Schema.Struct({
  date: IsoDateSchema,
  B0: Schema.optionalKey(Schema.Finite),
  F4: Schema.optionalKey(Schema.Finite),
  O1: Schema.optionalKey(Schema.Finite),
})

const CalendarRowSchema = Schema.Struct({
  date: IsoDateSchema,
  openMs: Schema.Int,
  minutes: Schema.Int.check(Schema.isGreaterThan(0)),
})

export type DailyBarRow = typeof DailyBarRowSchema.Type
export type IntradayBarRow = typeof IntradayBarRowSchema.Type
export type BaselineReturnRow = typeof BaselineReturnRowSchema.Type
export type CalendarRow = typeof CalendarRowSchema.Type

const ManifestFileSchema = Schema.Struct({
  kind: CubeFileKindSchema,
  path: StrictNonEmptyStringSchema,
  sha256: Sha256Schema,
  bytes: NonNegativeIntegerSchema,
  rowCount: NonNegativeIntegerSchema,
})

const SplitWindowSchema = Schema.Struct({
  first: IsoDateSchema,
  last: IsoDateSchema,
  count: NonNegativeIntegerSchema,
})

export const DevCubeManifestSchema = Schema.Struct({
  schemaVersion: CubeSchemaVersionSchema,
  format: CubeFormatSchema,
  devCutoff: IsoDateSchema,
  canonicalDevCutoff: IsoDateSchema,
  excludedHoldoutStart: IsoDateSchema,
  sourceCommit: StrictNonEmptyStringSchema,
  hasBaselines: Schema.Boolean,
  baselineSeries: Schema.Array(BaselineSeriesSchema),
  splits: Schema.Struct({
    train: SplitWindowSchema,
    validation: SplitWindowSchema,
  }),
  dateRange: Schema.Struct({
    first: IsoDateSchema,
    last: IsoDateSchema,
  }),
  symbols: Schema.Array(StrictNonEmptyStringSchema),
  rowCount: NonNegativeIntegerSchema,
  files: Schema.Array(ManifestFileSchema),
})

export type DevCubeManifestFile = typeof ManifestFileSchema.Type
export type DevCubeManifest = typeof DevCubeManifestSchema.Type

export interface DevCubeInputDataset {
  readonly calendar: readonly CalendarRow[]
  readonly dailyBars: readonly DailyBarRow[]
  readonly intradayBars?: readonly IntradayBarRow[]
  readonly baselineReturns?: readonly BaselineReturnRow[]
}

export interface ExportDevCubeOptions {
  readonly outDir: string
  readonly devCutoff?: string
  readonly format?: CubeFormat
  readonly sourceCommit: string
  readonly requireBaselines?: boolean
}

export const decodeIsoDate = Schema.decodeUnknownResult(IsoDateSchema)
export const decodeFormat = Schema.decodeUnknownResult(CubeFormatSchema)
export const decodeCalendarRow = Schema.decodeUnknownResult(CalendarRowSchema)
export const decodeDailyBarRow = Schema.decodeUnknownResult(DailyBarRowSchema)
export const decodeIntradayBarRow = Schema.decodeUnknownResult(IntradayBarRowSchema)
export const decodeBaselineRow = Schema.decodeUnknownResult(BaselineReturnRowSchema)
export const decodeManifest = Schema.decodeUnknownResult(DevCubeManifestSchema)

export const exportError = (
  reason: CubeExportErrorReason,
  message: string,
  extra?: { readonly date?: string; readonly devCutoff?: string; readonly cause?: unknown },
) =>
  new DevCubeExportError({
    reason,
    message,
    ...(extra?.date === undefined ? {} : { date: extra.date }),
    ...(extra?.devCutoff === undefined ? {} : { devCutoff: extra.devCutoff }),
    ...(extra?.cause === undefined ? {} : { cause: Redacted.make(extra.cause) }),
  })

/** Validate and resolve the requested devCutoff against Bayn's canonical development split boundary. */
export const validateDevCutoff = (requested?: string): Result.Result<string, DevCubeExportError> => {
  const candidate = requested ?? CANONICAL_DEV_CUTOFF
  const parsed = decodeIsoDate(candidate)
  if (Result.isFailure(parsed)) {
    return Result.fail(
      exportError(CubeExportErrorReason.InvalidCutoff, `Invalid --dev-cutoff ISO date: ${candidate}`, {
        devCutoff: candidate,
        cause: parsed.failure,
      }),
    )
  }
  const devCutoff = parsed.success
  if (devCutoff > CANONICAL_DEV_CUTOFF || devCutoff >= EXCLUDED_HOLDOUT_START) {
    return Result.fail(
      exportError(
        CubeExportErrorReason.CutoffExceedsCanonical,
        `Requested devCutoff (${devCutoff}) exceeds Bayn canonical development cutoff (${CANONICAL_DEV_CUTOFF}); sealed holdout starts ${EXCLUDED_HOLDOUT_START}`,
        { devCutoff },
      ),
    )
  }
  return Result.succeed(devCutoff)
}
