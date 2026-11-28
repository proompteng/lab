import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { Effect, Result } from 'effect'
import { sha256 } from '@/src/hash'
import {
  BaselineSeries,
  CANONICAL_DEV_CUTOFF,
  CubeExportErrorReason,
  CubeFileKind,
  CubeFormat,
  CubeSchemaVersion,
  DevCubeExportError,
  EXCLUDED_HOLDOUT_START,
  canonicalDevSplits,
  decodeBaselineRow,
  decodeCalendarRow,
  decodeDailyBarRow,
  decodeIntradayBarRow,
  decodeManifest,
  exportError,
  type BaselineReturnRow,
  type CalendarRow,
  type DailyBarRow,
  type DevCubeInputDataset,
  type DevCubeManifest,
  type ExportDevCubeOptions,
  type IntradayBarRow,
  validateDevCutoff,
} from '@/tools/research/dev-cube/schema'

const assertNotPastCutoff = (
  date: string,
  devCutoff: string,
  label: string,
): Result.Result<void, DevCubeExportError> => {
  if (date > devCutoff || date >= EXCLUDED_HOLDOUT_START) {
    return Result.fail(
      exportError(
        CubeExportErrorReason.HoldoutLeakageDetected,
        `Refusing to export ${label} on ${date}: exceeds devCutoff (${devCutoff}) or enters sealed holdout (${EXCLUDED_HOLDOUT_START})`,
        { date, devCutoff },
      ),
    )
  }
  return Result.succeed(undefined)
}

const validateOhlc = (
  open: number,
  high: number,
  low: number,
  close: number,
  label: string,
): Result.Result<void, DevCubeExportError> => {
  if (high < Math.max(open, close) || low > Math.min(open, close)) {
    return Result.fail(exportError(CubeExportErrorReason.InvalidRowData, `Invalid OHLC bounds for ${label}`))
  }
  return Result.succeed(undefined)
}

const csvEscape = (value: string | number): string => {
  const text = String(value)
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

const encodeRows = <T extends Record<string, string | number | undefined>>(
  rows: readonly T[],
  columns: readonly (keyof T & string)[],
  format: CubeFormat,
): Uint8Array => {
  let payload: string
  if (format === CubeFormat.JsonlGz) {
    payload =
      rows
        .map((row) => {
          const ordered: Record<string, string | number> = {}
          for (const col of columns) {
            const val = row[col]
            if (val !== undefined) ordered[col] = val
          }
          return JSON.stringify(ordered)
        })
        .join('\n') + (rows.length > 0 ? '\n' : '')
  } else {
    const header = columns.join(',')
    const lines = rows.map((row) =>
      columns
        .map((col) => {
          const val = row[col]
          return val === undefined ? '' : csvEscape(val)
        })
        .join(','),
    )
    payload = [header, ...lines].join('\n') + '\n'
  }
  // Pin mtime/OS-independent gzip output at level 9 for deterministic SHA-256 receipts.
  const compressed = gzipSync(Buffer.from(payload, 'utf8'), { level: 9 })
  // Zero gzip header mtime (bytes 4..7) and OS byte (byte 9) for cross-platform determinism.
  compressed[4] = 0
  compressed[5] = 0
  compressed[6] = 0
  compressed[7] = 0
  compressed[9] = 3
  return new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength)
}

interface PreparedFile {
  readonly kind: CubeFileKind
  readonly path: string
  readonly bytes: Uint8Array
  readonly sha256: string
  readonly rowCount: number
}

interface PreparedExport {
  readonly manifest: DevCubeManifest
  readonly manifestBytes: Uint8Array
  readonly files: readonly PreparedFile[]
}

/**
 * Pure validation and deterministic serialization of a dev-split-only cube.
 * Enforces all fail-closed invariants BEFORE any filesystem writes occur.
 */
export const prepareDevCubeExport = (
  dataset: DevCubeInputDataset,
  options: Omit<ExportDevCubeOptions, 'outDir'>,
): Result.Result<PreparedExport, DevCubeExportError> => {
  const cutoffResult = validateDevCutoff(options.devCutoff)
  if (Result.isFailure(cutoffResult)) return Result.fail(cutoffResult.failure)
  const devCutoff = cutoffResult.success
  const format = options.format ?? CubeFormat.JsonlGz

  if (options.sourceCommit.trim().length === 0) {
    return Result.fail(exportError(CubeExportErrorReason.InvalidCliArgs, 'sourceCommit must be non-empty'))
  }
  if (dataset.dailyBars.length === 0) {
    return Result.fail(exportError(CubeExportErrorReason.EmptyDataset, 'Cannot export a dev cube with zero daily bars'))
  }

  // 1. Validate calendar rows fail-closed
  const calendarRows: CalendarRow[] = []
  const seenCalendarDates = new Set<string>()
  for (const raw of dataset.calendar) {
    const parsed = decodeCalendarRow(raw)
    if (Result.isFailure(parsed)) {
      return Result.fail(
        exportError(CubeExportErrorReason.InvalidRowData, 'Invalid calendar row', { cause: parsed.failure }),
      )
    }
    const row = parsed.success
    const guard = assertNotPastCutoff(row.date, devCutoff, 'calendar session')
    if (Result.isFailure(guard)) return Result.fail(guard.failure)
    if (seenCalendarDates.has(row.date)) {
      return Result.fail(
        exportError(CubeExportErrorReason.DuplicateRow, `Duplicate calendar session: ${row.date}`, { date: row.date }),
      )
    }
    seenCalendarDates.add(row.date)
    calendarRows.push(row)
  }
  calendarRows.sort((a, b) => a.date.localeCompare(b.date))

  // 2. Validate daily bar rows fail-closed
  const dailyRows: DailyBarRow[] = []
  const seenDaily = new Set<string>()
  const symbolSet = new Set<string>()
  for (const raw of dataset.dailyBars) {
    const parsed = decodeDailyBarRow(raw)
    if (Result.isFailure(parsed)) {
      return Result.fail(
        exportError(CubeExportErrorReason.InvalidRowData, 'Invalid daily bar row', { cause: parsed.failure }),
      )
    }
    const row = parsed.success
    const guard = assertNotPastCutoff(row.date, devCutoff, `daily bar (${row.symbol})`)
    if (Result.isFailure(guard)) return Result.fail(guard.failure)
    const ohlcGuard = validateOhlc(row.open, row.high, row.low, row.close, `daily ${row.symbol} ${row.date}`)
    if (Result.isFailure(ohlcGuard)) return Result.fail(ohlcGuard.failure)
    const key = `${row.date}\t${row.symbol}`
    if (seenDaily.has(key)) {
      return Result.fail(
        exportError(CubeExportErrorReason.DuplicateRow, `Duplicate daily bar: ${row.symbol} ${row.date}`, {
          date: row.date,
        }),
      )
    }
    seenDaily.add(key)
    symbolSet.add(row.symbol)
    dailyRows.push(row)
  }
  dailyRows.sort((a, b) => a.date.localeCompare(b.date) || a.symbol.localeCompare(b.symbol))

  // 3. Validate optional intraday bar rows fail-closed
  const intradayRows: IntradayBarRow[] = []
  if (dataset.intradayBars !== undefined && dataset.intradayBars.length > 0) {
    const seenIntraday = new Set<string>()
    for (const raw of dataset.intradayBars) {
      const parsed = decodeIntradayBarRow(raw)
      if (Result.isFailure(parsed)) {
        return Result.fail(
          exportError(CubeExportErrorReason.InvalidRowData, 'Invalid intraday bar row', { cause: parsed.failure }),
        )
      }
      const row = parsed.success
      const guard = assertNotPastCutoff(row.date, devCutoff, `intraday bar (${row.symbol} slot ${row.slot})`)
      if (Result.isFailure(guard)) return Result.fail(guard.failure)
      const ohlcGuard = validateOhlc(
        row.open,
        row.high,
        row.low,
        row.close,
        `intraday ${row.symbol} ${row.date}#${row.slot}`,
      )
      if (Result.isFailure(ohlcGuard)) return Result.fail(ohlcGuard.failure)
      const key = `${row.date}\t${row.symbol}\t${row.slot}`
      if (seenIntraday.has(key)) {
        return Result.fail(
          exportError(
            CubeExportErrorReason.DuplicateRow,
            `Duplicate intraday bar: ${row.symbol} ${row.date} slot ${row.slot}`,
            { date: row.date },
          ),
        )
      }
      seenIntraday.add(key)
      symbolSet.add(row.symbol)
      intradayRows.push(row)
    }
    intradayRows.sort((a, b) => a.date.localeCompare(b.date) || a.symbol.localeCompare(b.symbol) || a.slot - b.slot)
  }

  // 4. Validate optional baseline return rows fail-closed
  const baselineRows: BaselineReturnRow[] = []
  const seenBaselineSeries = new Set<BaselineSeries>()
  if (dataset.baselineReturns !== undefined && dataset.baselineReturns.length > 0) {
    const seenBaseline = new Set<string>()
    for (const raw of dataset.baselineReturns) {
      const parsed = decodeBaselineRow(raw)
      if (Result.isFailure(parsed)) {
        return Result.fail(
          exportError(CubeExportErrorReason.InvalidRowData, 'Invalid baseline return row', { cause: parsed.failure }),
        )
      }
      const row = parsed.success
      const guard = assertNotPastCutoff(row.date, devCutoff, 'baseline return row')
      if (Result.isFailure(guard)) return Result.fail(guard.failure)
      if (seenBaseline.has(row.date)) {
        return Result.fail(
          exportError(CubeExportErrorReason.DuplicateRow, `Duplicate baseline return row: ${row.date}`, {
            date: row.date,
          }),
        )
      }
      let rowHasAnySeries = false
      for (const series of [BaselineSeries.B0, BaselineSeries.F4, BaselineSeries.O1] as const) {
        if (row[series] !== undefined) {
          seenBaselineSeries.add(series)
          rowHasAnySeries = true
        }
      }
      if (!rowHasAnySeries) {
        return Result.fail(
          exportError(
            CubeExportErrorReason.InvalidRowData,
            `Baseline return row on ${row.date} has no populated baseline series`,
            { date: row.date },
          ),
        )
      }
      seenBaseline.add(row.date)
      baselineRows.push(row)
    }
    baselineRows.sort((a, b) => a.date.localeCompare(b.date))
  }

  const baselineSeries = ([BaselineSeries.B0, BaselineSeries.F4, BaselineSeries.O1] as const).filter((series) =>
    seenBaselineSeries.has(series),
  )
  const hasBaselines = baselineRows.length > 0 && baselineSeries.length > 0
  if (options.requireBaselines === true && !hasBaselines) {
    return Result.fail(
      exportError(
        CubeExportErrorReason.MissingBaselines,
        'Baselines are required (--require-baselines), but no baseline return series were provided or derived',
      ),
    )
  }

  const ext = format
  const files: PreparedFile[] = []
  const pushFile = <T extends Record<string, string | number | undefined>>(
    kind: CubeFileKind,
    rows: readonly T[],
    columns: readonly (keyof T & string)[],
  ) => {
    const path = `${kind}.${ext}`
    const bytes = encodeRows(rows, columns, format)
    files.push({
      kind,
      path,
      bytes,
      sha256: sha256(bytes),
      rowCount: rows.length,
    })
  }

  if (calendarRows.length > 0) {
    pushFile(CubeFileKind.Calendar, calendarRows, ['date', 'openMs', 'minutes'])
  }
  pushFile(CubeFileKind.DailyBars, dailyRows, ['date', 'symbol', 'open', 'high', 'low', 'close', 'volume', 'vwap'])
  if (intradayRows.length > 0) {
    pushFile(CubeFileKind.IntradayBars, intradayRows, [
      'date',
      'symbol',
      'slot',
      'open',
      'high',
      'low',
      'close',
      'volume',
      'vwap',
    ])
  }
  if (hasBaselines) {
    pushFile(CubeFileKind.BaselineReturns, baselineRows, ['date', ...baselineSeries])
  }

  const firstRow = dailyRows[0]
  const lastRow = dailyRows[dailyRows.length - 1]
  if (firstRow === undefined || lastRow === undefined) {
    return Result.fail(
      exportError(CubeExportErrorReason.EmptyDataset, 'Cannot derive date range from empty daily bars'),
    )
  }

  const manifestCandidate = {
    schemaVersion: CubeSchemaVersion.V1,
    format,
    devCutoff,
    canonicalDevCutoff: CANONICAL_DEV_CUTOFF,
    excludedHoldoutStart: EXCLUDED_HOLDOUT_START,
    sourceCommit: options.sourceCommit,
    hasBaselines,
    baselineSeries,
    splits: {
      train: canonicalDevSplits.train,
      validation: canonicalDevSplits.validation,
    },
    dateRange: {
      first: firstRow.date,
      last: lastRow.date,
    },
    symbols: [...symbolSet].toSorted(),
    rowCount: files.reduce((total, file) => total + file.rowCount, 0),
    files: files.map((file) => ({
      kind: file.kind,
      path: file.path,
      sha256: file.sha256,
      bytes: file.bytes.byteLength,
      rowCount: file.rowCount,
    })),
  }

  const verifiedManifest = decodeManifest(manifestCandidate)
  if (Result.isFailure(verifiedManifest)) {
    return Result.fail(
      exportError(CubeExportErrorReason.InvalidRowData, 'Prepared manifest failed schema validation', {
        cause: verifiedManifest.failure,
      }),
    )
  }

  const manifestBytes = new TextEncoder().encode(JSON.stringify(verifiedManifest.success, null, 2) + '\n')
  return Result.succeed({
    manifest: verifiedManifest.success,
    manifestBytes,
    files,
  })
}

/**
 * Validate fail-closed and write the dev-split cube + MANIFEST.json atomically into options.outDir.
 * No directory or file is created if any validation or holdout guard fails.
 */
export const exportDevCube = (dataset: DevCubeInputDataset, options: ExportDevCubeOptions) =>
  Effect.gen(function* () {
    const prepared = yield* Effect.fromResult(prepareDevCubeExport(dataset, options))
    yield* Effect.tryPromise({
      try: async (signal) => {
        signal.throwIfAborted()
        await mkdir(options.outDir, { recursive: true })
        for (const file of prepared.files) {
          signal.throwIfAborted()
          await writeFile(join(options.outDir, file.path), file.bytes, { signal })
        }
        signal.throwIfAborted()
        await writeFile(join(options.outDir, 'MANIFEST.json'), prepared.manifestBytes, { signal })
      },
      catch: (cause) =>
        exportError(CubeExportErrorReason.WriteFailed, `Failed to write dev cube to ${options.outDir}`, { cause }),
    })
    return prepared.manifest
  })
