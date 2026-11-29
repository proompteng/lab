import { join } from 'node:path'
import { Effect, Result } from 'effect'
import { type IsoDate } from '@/src/schemas'
import { normalizeResearchCalendar, requireCalendarCoverage, type Session } from '@/tools/research-lib/calendar'
import {
  S3ArchiveError,
  countArchiveLines,
  decodeArchiveJson,
  readGzipLines,
  type ArchiveReader,
  withS3Archive,
} from '@/tools/research-lib/s3-archive'
import { computeDevBaselineReturns, dailySymbols, intradaySymbols } from '@/tools/research/dev-cube/baselines'
import {
  CANONICAL_DEV_CUTOFF,
  CubeExportErrorReason,
  DevCubeExportError,
  canonicalDevSplits,
  decodeIsoDate,
  exportError,
  type DailyBarRow,
  type DevCubeInputDataset,
  type IntradayBarRow,
  validateDevCutoff,
} from '@/tools/research/dev-cube/schema'
import { receipts, tapeReceipt } from '@/tools/research/etf/pure-etf-dual-horizon-data'

const dailyStampPattern = /^\d{4}-\d{2}-\d{2}T0[45]:00:00(?:\.\d+)?Z$/
const intradayStampPattern = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:00(?:\.0+)?(?:Z|\+00:00)$/

const parseBarValues = (fields: readonly string[], vwapIndex: number, label: string) => {
  const open = Number(fields[2])
  const high = Number(fields[3])
  const low = Number(fields[4])
  const close = Number(fields[5])
  const volume = Number(fields[6])
  const vwap = Number(fields[vwapIndex])
  if (
    ![open, high, low, close, volume, vwap].every((v) => Number.isFinite(v) && v > 0) ||
    high < Math.max(open, close) ||
    low > Math.min(open, close) ||
    !Number.isSafeInteger(volume)
  ) {
    throw exportError(CubeExportErrorReason.InvalidRowData, `Invalid OHLCV bar in archive: ${label}`)
  }
  return { open, high, low, close, volume, vwap }
}

const decodeIsoDateOrThrow = (date: string, label: string): IsoDate => {
  const parsed = decodeIsoDate(date)
  if (Result.isFailure(parsed)) {
    throw exportError(CubeExportErrorReason.InvalidRowData, `Invalid ISO date for ${label}: ${date}`, {
      date,
      cause: parsed.failure,
    })
  }
  return parsed.success
}

/**
 * Load ONLY development-split calendar and bars from Bayn's content-addressed archive reader.
 * Never opens sealed holdout manifests, calendars, or intraday archives.
 */
export const loadDevSplitFromArchive = async (
  archive: ArchiveReader,
  options: { readonly devCutoff?: string; readonly includeIntraday?: boolean } = {},
): Promise<DevCubeInputDataset> => {
  const cutoffResult = validateDevCutoff(options.devCutoff)
  if (Result.isFailure(cutoffResult)) throw cutoffResult.failure
  const devCutoff = cutoffResult.success

  const { datasets, calendars } = receipts
  // Authenticate dev-accessible upstream manifests only; never touch datasets.recent or calendars.recent.
  await archive.readJson(`${datasets.daily.prefix}/MANIFEST.json`, datasets.daily.manifestSha256)
  await archive.readJson(`${datasets.macro.prefix}/MANIFEST.json`, datasets.macro.manifestSha256)
  if (options.includeIntraday === true) {
    await archive.readJson(`${datasets.blind.prefix}/MANIFEST.json`, datasets.blind.manifestSha256)
  }

  const blindCalendarResponse = await archive.readJson(
    `${calendars.blind.prefix}/${calendars.blind.name}`,
    calendars.blind.sha256,
  )
  const fullDevCalendar: readonly Session[] = requireCalendarCoverage(
    normalizeResearchCalendar({
      query: { start: canonicalDevSplits.train.first, end: CANONICAL_DEV_CUTOFF },
      response: blindCalendarResponse,
    }),
    canonicalDevSplits.train.first,
    CANONICAL_DEV_CUTOFF,
    canonicalDevSplits.train.count + canonicalDevSplits.validation.count,
  )
  const devCalendar = fullDevCalendar
    .filter(({ date }) => date <= devCutoff)
    .map((session) => ({
      date: decodeIsoDateOrThrow(session.date, 'calendar session'),
      openMs: session.openMs,
      minutes: session.minutes,
    }))
  const allowedDates = new Map(devCalendar.map((session) => [session.date as string, session]))

  const dailyBars: DailyBarRow[] = []
  for (const kind of ['daily', 'macro'] as const) {
    const receipt = datasets[kind]
    const seen = new Map<string, string>()
    const rows = await archive.readGzip(
      tapeReceipt(receipt),
      countArchiveLines((line) => {
        const tab = line.indexOf('\t')
        if (tab <= 0) return
        const symbol = line.slice(0, tab)
        if (!dailySymbols.has(symbol)) return
        const fields = line.split('\t')
        const stamp = fields[1]
        if (fields.length !== 8 || stamp === undefined || !dailyStampPattern.test(stamp)) {
          throw exportError(CubeExportErrorReason.InvalidRowData, `Malformed ${kind} archive row: ${symbol}`)
        }
        const date = stamp.slice(0, 10)
        // Upstream 10yr daily archive includes holdout rows; drop strictly beyond devCutoff before buffering.
        if (date > devCutoff) return
        const session = allowedDates.get(date)
        if (session === undefined) {
          throw exportError(CubeExportErrorReason.InvalidRowData, `Off-calendar ${kind} bar: ${symbol} ${date}`, {
            date,
          })
        }
        if ((kind === 'macro') !== (symbol === 'DIA' || symbol === 'UUP')) {
          throw exportError(CubeExportErrorReason.InvalidRowData, `Unexpected symbol ${symbol} in ${kind} archive`)
        }
        const prevDate = seen.get(symbol)
        if (prevDate !== undefined && date <= prevDate) {
          throw exportError(
            CubeExportErrorReason.DuplicateRow,
            `Unordered or duplicate ${kind} bar: ${symbol} ${date}`,
            {
              date,
            },
          )
        }
        seen.set(symbol, date)
        const parsed = parseBarValues(fields, 7, `${symbol} ${date}`)
        dailyBars.push({ date: session.date, symbol, ...parsed })
      }),
    )
    if (rows !== receipt.rows) {
      throw exportError(
        CubeExportErrorReason.ArchiveReadFailed,
        `Archive row count mismatch for ${kind}: got ${rows}, expected ${receipt.rows}`,
      )
    }
  }

  const intradayBars: IntradayBarRow[] = []
  if (options.includeIntraday === true) {
    const receipt = datasets.blind
    const lastSeen = new Map<string, number>()
    let headerRows = 0
    const rows = await archive.readGzip(
      tapeReceipt(receipt),
      countArchiveLines((line, index) => {
        if (index === 0 && line === 'symbol\tt\to\th\tl\tc\tv\tn\tvw') {
          headerRows++
          return
        }
        const tab = line.indexOf('\t')
        if (tab <= 0) return
        const symbol = line.slice(0, tab)
        if (!intradaySymbols.has(symbol)) return
        const fields = line.split('\t')
        const stamp = fields[1]
        if (fields.length !== 9 || stamp === undefined || !intradayStampPattern.test(stamp)) {
          throw exportError(CubeExportErrorReason.InvalidRowData, `Malformed blind intraday bar: ${symbol}`)
        }
        const date = stamp.slice(0, 10)
        if (date > devCutoff) return
        const session = allowedDates.get(date)
        const time = Date.parse(stamp)
        if (session === undefined || !Number.isFinite(time) || time <= (lastSeen.get(symbol) ?? -Infinity)) {
          throw exportError(CubeExportErrorReason.InvalidRowData, `Invalid intraday timestamp: ${symbol} ${stamp}`, {
            date,
          })
        }
        lastSeen.set(symbol, time)
        const slots = session.minutes / 5
        const slot = (time - session.openMs) / 300_000
        if (!Number.isInteger(slot)) {
          throw exportError(CubeExportErrorReason.InvalidRowData, `Off-grid 5m bar: ${symbol} ${stamp}`, { date })
        }
        if (slot < 0 || slot >= slots) return
        const parsed = parseBarValues(fields, 8, `${symbol} ${stamp}`)
        intradayBars.push({ date: session.date, symbol, slot, ...parsed })
      }),
    )
    if (rows - headerRows !== receipt.rows) {
      throw exportError(
        CubeExportErrorReason.ArchiveReadFailed,
        `Archive row count mismatch for blind 5m: got ${rows - headerRows}, expected ${receipt.rows}`,
      )
    }
  }

  const baseDataset = {
    calendar: devCalendar,
    dailyBars,
    ...(intradayBars.length > 0 ? { intradayBars } : {}),
  }
  const computedBaselines = computeDevBaselineReturns(baseDataset)
  if (Result.isFailure(computedBaselines)) throw computedBaselines.failure

  return {
    ...baseDataset,
    ...(computedBaselines.success.length > 0 ? { baselineReturns: computedBaselines.success } : {}),
  }
}

export const loadDevSplitFromDirectory = (
  directory: string,
  options: { readonly devCutoff?: string; readonly includeIntraday?: boolean } = {},
) =>
  Effect.tryPromise({
    try: (signal) =>
      loadDevSplitFromArchive(
        {
          readJson: async (key, digest) => decodeArchiveJson(await Bun.file(join(directory, key)).bytes(), key, digest),
          readGzip: (receipt, consume) =>
            readGzipLines(Bun.file(join(directory, receipt.key)).stream(), receipt, signal, consume),
        },
        options,
      ),
    catch: (cause) =>
      cause instanceof DevCubeExportError
        ? cause
        : exportError(CubeExportErrorReason.ArchiveReadFailed, `Unable to read local archive mirror at ${directory}`, {
            cause,
          }),
  })

export const loadDevSplitFromS3 = (options: { readonly devCutoff?: string; readonly includeIntraday?: boolean } = {}) =>
  withS3Archive((archive) => loadDevSplitFromArchive(archive, options)).pipe(
    Effect.mapError(
      (cause): DevCubeExportError =>
        cause instanceof S3ArchiveError
          ? exportError(CubeExportErrorReason.ArchiveReadFailed, cause.message, { cause })
          : exportError(CubeExportErrorReason.ArchiveReadFailed, 'Unable to read S3 dev-split archive', { cause }),
    ),
  )
