import {
  continuousMarketHours,
  isContinuousMarket,
  snapshotMarketCloseAt,
  marketHoursAreCanonical,
} from '../../market-hours'
import { InstrumentSymbolSchema, MarketKind } from '../../instruments'
import { equitySessionHistoryMinutes, marketHistoryMinutes } from '../history'
import { maximumBarPublicationDelayMs } from './bar-publication'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result, sha256 } from '../../hash'
import { marketCalendarSchemaVersion, marketCalendarSource } from '../../broker/alpaca/model'
import { IsoDateSchema, isUtcInstant } from '../../schemas'
import type {
  IntradayArchiveWatermark,
  IntradayBar,
  IntradayCandidateExclusion,
  IntradayLineage,
  IntradayMarketSnapshot,
  IntradayQuote,
  IntradayRecordIdentity,
  IntradaySnapshotFailureReason,
  IntradaySnapshotManifest,
  IntradaySnapshotQuery,
  IntradaySnapshotRequest,
  IntradayTrade,
} from './model'
import {
  IntradayBenchmarkEvidencePolicy,
  usesCompletedBarBenchmark,
  usesOptionalSpyBars,
  IntradayCandidateEvidencePolicy,
  IntradayIngestionDelayDirection,
  IntradaySnapshotFailure,
  IntradaySnapshotPurpose,
  intradaySnapshotSymbols,
  usesWindowTradeEvidence,
  usesOptionalTradeEvidence,
} from './model'
import type { IntradayArchiveWatermarkRow, IntradayBarRow, IntradayQuoteRow, IntradayTradeRow } from './rows'
import {
  decodeGeneratedIntradayBarRow,
  decodeIntradayArchiveWatermarkRows,
  decodeIntradayBarRows,
  decodeIntradayQuoteRows,
  decodeIntradayTradeRows,
} from './rows'
import {
  compareIntradayInstants,
  intradayAgeNanos,
  intradayEquityClockSession,
  intradayInstantNanos,
  intradayInstantRelativeNanos,
  millisecondsAsNanos,
  parseCanonicalUtcMillis,
} from './time'

const minuteMs = 60_000
export const maximumIntradayObservationLagMs = 20 * minuteMs
export const maximumIntradayQuoteAgeMs = 5 * minuteMs
export const minimumIntradayQuoteAgeMs = 1_000
const maximumUniverseSize = 64
const numericStringPattern = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/
const sourceTopicPattern = /^[A-Za-z0-9._-]+$/
const isIsoDate = Schema.is(IsoDateSchema)
const isInstrumentSymbol = Schema.is(InstrumentSymbolSchema)
const isIntradaySnapshotPurpose = Schema.is(Schema.Enum(IntradaySnapshotPurpose))
const maximumNonNegativeInt32 = 2_147_483_647
const maximumNonNegativeInt64Text = '9223372036854775807'

const ReplayArchiveWatermarkSchema = Schema.Struct({
  sourceTopic: Schema.String,
  sourcePartition: Schema.Finite,
  inclusiveLastOffset: Schema.String,
})

const ReplayLineageSchema = Schema.Struct({
  sourceTopic: Schema.String,
  sourcePartition: Schema.Finite,
  firstOffset: Schema.String,
  lastOffset: Schema.String,
  recordCount: Schema.Finite,
})

const ReplayCalendarSchema = Schema.Struct({
  schemaVersion: Schema.String,
  source: Schema.String,
  requestedRange: Schema.Struct({ start: Schema.String, end: Schema.String }),
  timeZone: Schema.String,
  sessions: Schema.Array(
    Schema.Struct({
      date: Schema.String,
      openAt: Schema.String,
      closeAt: Schema.String,
    }),
  ),
  normalizedResponseHash: Schema.String,
})

const ReplaySnapshotEnvelopeSchema = Schema.Struct({
  bars: Schema.Array(Schema.Unknown),
  quotes: Schema.Array(Schema.Unknown),
  trades: Schema.Array(Schema.Unknown),
  latestQuotes: Schema.Record(Schema.String, Schema.Unknown),
  manifest: Schema.Struct({
    schemaVersion: Schema.String,
    sessionDate: Schema.String,
    calendar: ReplayCalendarSchema,
    rangeStartAt: Schema.String,
    rangeEndAt: Schema.String,
    observedAt: Schema.String,
    universeId: Schema.String,
    universeSymbolHash: Schema.String,
    symbols: Schema.Array(Schema.String),
    candidateSymbols: Schema.optionalKey(Schema.Array(Schema.String)),
    candidateEvidencePolicy: Schema.optionalKey(Schema.Enum(IntradayCandidateEvidencePolicy)),
    benchmarkEvidencePolicy: Schema.optionalKey(Schema.Enum(IntradayBenchmarkEvidencePolicy)),
    benchmarkSymbols: Schema.optionalKey(Schema.Array(Schema.String)),
    candidateExclusions: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          symbol: Schema.String,
          reason: Schema.Literals(['not-ready', 'freshness']),
          message: Schema.String,
        }),
      ),
    ),
    feed: Schema.String,
    delayClass: Schema.String,
    sourceTopics: Schema.Struct({ bars: Schema.String, quotes: Schema.String, trades: Schema.String }),
    archiveWatermarks: Schema.Array(ReplayArchiveWatermarkSchema),
    maximumQuoteAgeMs: Schema.Finite,
    minimumWatermarkLagMs: Schema.Finite,
    barCount: Schema.Finite,
    quoteCount: Schema.Finite,
    tradeCount: Schema.Finite,
    barsContentHash: Schema.String,
    quotesContentHash: Schema.String,
    tradesContentHash: Schema.String,
    lineage: Schema.Array(ReplayLineageSchema),
    contentHash: Schema.String,
    snapshotId: Schema.String,
  }),
})

const decodeReplaySnapshotEnvelope = Schema.decodeUnknownResult(ReplaySnapshotEnvelopeSchema)

// ClickHouse orders String values by their binary representation. Source topics
// are restricted to Kafka's ASCII name domain, so code-unit comparison is the
// exact in-process equivalent and cannot vary with the host locale.
const compareCanonicalText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const isCanonicalUnsignedInt = (value: string): boolean => {
  if (typeof value !== 'string') return false
  const length = value.length
  if (length === 0 || (length > 1 && value.charCodeAt(0) === 48)) return false
  for (let index = 0; index < length; index++) {
    const code = value.charCodeAt(index)
    if (code < 48 || code > 57) return false
  }
  return true
}

const isCanonicalNonNegativeInt64 = (value: string): boolean =>
  isCanonicalUnsignedInt(value) && (value.length < 19 || (value.length === 19 && value <= maximumNonNegativeInt64Text))

const failure = (
  reason: IntradaySnapshotFailureReason,
  message: string,
  facts?: Readonly<Record<string, unknown>>,
  cause?: unknown,
): IntradaySnapshotFailure =>
  new IntradaySnapshotFailure({
    reason,
    message,
    ...(facts === undefined ? {} : { facts }),
    ...(cause === undefined ? {} : { cause }),
  })

const epoch = (value: string): number => {
  const fast = parseCanonicalUtcMillis(value)
  return Number.isFinite(fast) ? fast : Date.parse(value)
}
const isCanonicalInstant = (value: string): boolean => {
  if (typeof value !== 'string') return false
  if (isUtcInstant(value)) return true
  if (value.length === 24) return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value
}

const isCanonicalSortedUnique = (values: readonly string[]): boolean => {
  const length = values.length
  let previous = ''
  for (let index = 0; index < length; index++) {
    const value = values[index]
    if (typeof value !== 'string' || (index > 0 && previous >= value)) return false
    previous = value
  }
  return true
}

const isSortedSubset = (subset: readonly string[], superset: readonly string[]): boolean => {
  let superIndex = 0
  const superLength = superset.length
  for (let index = 0; index < subset.length; index++) {
    const target = subset[index]!
    while (superIndex < superLength && superset[superIndex]! < target) superIndex++
    if (superIndex >= superLength || superset[superIndex] !== target) return false
    superIndex++
  }
  return true
}

const candidateEvidencePolicyValues = new Set<string>(Object.values(IntradayCandidateEvidencePolicy))

const calendarMaterial = (
  calendar: Exclude<IntradaySnapshotQuery['calendar'], { readonly schedule: 'CONTINUOUS' }>,
) => ({
  schemaVersion: calendar.schemaVersion,
  source: calendar.source,
  requestedRange: calendar.requestedRange,
  timeZone: calendar.timeZone,
  sessions: calendar.sessions,
  providerSessions: calendar.providerSessions,
})

interface VerifiedCalendarEntry {
  readonly rangeStart: string
  readonly rangeEnd: string
  readonly sessionByDate: ReadonlyMap<string, { readonly openAt: string; readonly closeAt: string }>
}

const verifiedCalendars = new WeakMap<IntradaySnapshotQuery['calendar'], VerifiedCalendarEntry>()
const verifiedQueries = new WeakSet<IntradaySnapshotQuery>()
const verifiedRequests = new WeakSet<IntradaySnapshotRequest>()

const validateCalendar = (
  request: IntradaySnapshotQuery,
): Result.Result<IntradaySnapshotQuery['calendar'], IntradaySnapshotFailure> => {
  let { calendar } = request
  if (isContinuousMarket(calendar)) {
    return request.feed === 'us' &&
      calendar.source === continuousMarketHours.source &&
      calendar.schedule === continuousMarketHours.schedule
      ? Result.succeed(Object.freeze({ ...calendar }))
      : Result.fail(
          failure('request', 'continuous market hours require the crypto feed and observation accounting date'),
        )
  }
  if (request.feed === 'us') return Result.fail(failure('request', 'crypto data cannot bind an exchange calendar'))
  const cached = verifiedCalendars.get(calendar)
  if (cached !== undefined) {
    if (cached.rangeStart > request.sessionDate || cached.rangeEnd < request.sessionDate) {
      return Result.fail(failure('request', 'intraday snapshot must bind a canonical calendar observation range'))
    }
    const session = cached.sessionByDate.get(request.sessionDate)
    const dayOfWeek = new Date(`${request.sessionDate}T00:00:00.000Z`).getUTCDay()
    if (session === undefined || dayOfWeek === 0 || dayOfWeek === 6) {
      return Result.fail(failure('request', 'intraday snapshot date is not a finalized exchange session'))
    }
    if (request.rangeStartAt < session.openAt || request.rangeEndAt > session.closeAt) {
      return Result.fail(failure('request', 'intraday range must remain within the bound regular exchange session'))
    }
    return Result.succeed(calendar)
  }
  if (
    calendar.schemaVersion !== marketCalendarSchemaVersion ||
    calendar.source !== marketCalendarSource ||
    calendar.timeZone !== 'UTC' ||
    !isIsoDate(calendar.requestedRange.start) ||
    !isIsoDate(calendar.requestedRange.end) ||
    calendar.requestedRange.start > request.sessionDate ||
    calendar.requestedRange.end < request.sessionDate
  ) {
    return Result.fail(failure('request', 'intraday snapshot must bind a canonical calendar observation range'))
  }
  const expectedHash = canonicalHashV1Result(calendarMaterial(calendar))
  if (Result.isFailure(expectedHash)) {
    return Result.fail(
      failure('request', 'intraday calendar observation is not canonically hashable', undefined, expectedHash.failure),
    )
  }
  if (
    expectedHash.success !== calendar.normalizedResponseHash ||
    !Array.isArray(calendar.sessions) ||
    !Array.isArray(calendar.providerSessions)
  ) {
    return Result.fail(failure('request', 'intraday calendar observation hash does not match its normalized content'))
  }
  calendar = Object.freeze({
    ...calendar,
    requestedRange: Object.freeze({ ...calendar.requestedRange }),
    sessions: Object.freeze(Array.from(calendar.sessions, (session) => Object.freeze({ ...session }))),
    providerSessions: Object.freeze(Array.from(calendar.providerSessions, (session) => Object.freeze({ ...session }))),
  })
  if (calendar.normalizedResponseHash !== expectedHash.success || !marketHoursAreCanonical(calendar)) {
    return Result.fail(failure('request', 'intraday calendar observation hash does not match its normalized content'))
  }
  const sessionByDate = new Map<string, { readonly openAt: string; readonly closeAt: string }>()
  let previousDate: string | undefined
  for (const session of calendar.sessions) {
    if (
      !isIsoDate(session.date) ||
      session.date < calendar.requestedRange.start ||
      session.date > calendar.requestedRange.end ||
      !isCanonicalInstant(session.openAt) ||
      !isCanonicalInstant(session.closeAt) ||
      session.openAt.slice(0, 10) !== session.date ||
      session.closeAt.slice(0, 10) !== session.date ||
      session.openAt >= session.closeAt ||
      (previousDate !== undefined && previousDate >= session.date)
    ) {
      return Result.fail(failure('request', 'intraday calendar sessions must be unique, ordered, and canonical'))
    }
    previousDate = session.date
    sessionByDate.set(session.date, session)
  }
  verifiedCalendars.set(calendar, {
    rangeStart: calendar.requestedRange.start,
    rangeEnd: calendar.requestedRange.end,
    sessionByDate,
  })
  const session = sessionByDate.get(request.sessionDate)
  const dayOfWeek = new Date(`${request.sessionDate}T00:00:00.000Z`).getUTCDay()
  if (session === undefined || dayOfWeek === 0 || dayOfWeek === 6) {
    return Result.fail(failure('request', 'intraday snapshot date is not a finalized exchange session'))
  }
  if (request.rangeStartAt < session.openAt || request.rangeEndAt > session.closeAt) {
    return Result.fail(failure('request', 'intraday range must remain within the bound regular exchange session'))
  }
  return Result.succeed(calendar)
}

const validateQuery = (
  request: IntradaySnapshotQuery,
): Result.Result<IntradaySnapshotQuery['calendar'], IntradaySnapshotFailure> => {
  if (verifiedQueries.has(request)) return Result.succeed(request.calendar)
  const start = epoch(request.rangeStartAt)
  const end = epoch(request.rangeEndAt)
  const observed = epoch(request.observedAt)
  if (
    !isCanonicalInstant(request.rangeStartAt) ||
    !isCanonicalInstant(request.rangeEndAt) ||
    !isCanonicalInstant(request.observedAt)
  ) {
    return Result.fail(failure('request', 'intraday snapshot instants must be canonical UTC milliseconds'))
  }
  if (
    !isIsoDate(request.sessionDate) ||
    (!isContinuousMarket(request.calendar) &&
      (request.rangeStartAt.slice(0, 10) !== request.sessionDate ||
        request.rangeEndAt.slice(0, 10) !== request.sessionDate ||
        request.observedAt.slice(0, 10) !== request.sessionDate))
  ) {
    return Result.fail(failure('request', 'intraday range and observation must remain within the declared session'))
  }
  const maximumWindowMinutes =
    request.feed === 'us'
      ? marketHistoryMinutes[MarketKind.Crypto]
      : request.purpose === IntradaySnapshotPurpose.ProtectionExcursion
        ? 45
        : request.purpose === IntradaySnapshotPurpose.BreadthRegime ||
            request.benchmarkEvidencePolicy === IntradayBenchmarkEvidencePolicy.CompletedBars ||
            request.benchmarkEvidencePolicy === IntradayBenchmarkEvidencePolicy.OptionalSpyBars
          ? equitySessionHistoryMinutes
          : marketHistoryMinutes[MarketKind.Equity]
  const duration = end - start
  if (
    duration <= 0 ||
    duration > maximumWindowMinutes * minuteMs ||
    duration % minuteMs !== 0 ||
    start % minuteMs !== 0 ||
    end % minuteMs !== 0
  ) {
    return Result.fail(
      failure(
        'request',
        `intraday range must contain one to ${maximumWindowMinutes} complete UTC-aligned one-minute bars`,
        { duration },
      ),
    )
  }
  if (
    !Number.isSafeInteger(request.minimumWatermarkLagMs) ||
    request.minimumWatermarkLagMs < 0 ||
    request.minimumWatermarkLagMs > 5 * minuteMs ||
    observed < end + request.minimumWatermarkLagMs
  ) {
    return Result.fail(failure('request', 'snapshot observation must follow its bounded archive watermark'))
  }
  if (observed - end > maximumIntradayObservationLagMs) {
    return Result.fail(failure('request', 'snapshot observation must remain within twenty minutes of the range end'))
  }
  if (
    !Number.isSafeInteger(request.maximumQuoteAgeMs) ||
    request.maximumQuoteAgeMs < minimumIntradayQuoteAgeMs ||
    request.maximumQuoteAgeMs > maximumIntradayQuoteAgeMs
  ) {
    return Result.fail(failure('request', 'maximum quote age must be between one second and five minutes'))
  }
  if (
    request.universe.length === 0 ||
    request.universe.length > maximumUniverseSize ||
    !isCanonicalSortedUnique(request.universe) ||
    request.universe.some((symbol) => !isInstrumentSymbol(symbol) || (request.feed === 'us') !== symbol.includes('/'))
  ) {
    return Result.fail(failure('request', 'intraday universe must be non-empty, unique, sorted, and canonical'))
  }
  if (request.universeSymbolHash !== sha256(request.universe.join(','))) {
    return Result.fail(failure('request', 'intraday universe hash does not match its canonical symbols'))
  }
  const requestedSymbols = intradaySnapshotSymbols(request)
  if (request.purpose !== undefined && !isIntradaySnapshotPurpose(request.purpose)) {
    return Result.fail(failure('request', 'intraday snapshot purpose is not supported'))
  }
  if (
    requestedSymbols.length === 0 ||
    requestedSymbols.length > request.universe.length ||
    !isCanonicalSortedUnique(requestedSymbols) ||
    !isSortedSubset(requestedSymbols, request.universe)
  ) {
    return Result.fail(
      failure('request', 'intraday snapshot symbols must be a non-empty canonical subset of the bound universe'),
    )
  }
  if (request.purpose !== undefined && request.symbols === undefined) {
    return Result.fail(failure('request', 'pricing snapshots require an explicit canonical symbol subset'))
  }
  if (
    request.purpose === IntradaySnapshotPurpose.ProtectionExcursion &&
    (request.feed !== 'iex' || requestedSymbols.length !== 1 || observed - end >= minuteMs)
  )
    return Result.fail(failure('request', 'protection excursion requires one current IEX symbol'))
  if (
    request.allowSparseExcursionBars !== undefined &&
    (request.allowSparseExcursionBars !== true || request.purpose !== IntradaySnapshotPurpose.ProtectionExcursion)
  )
    return Result.fail(failure('request', 'sparse excursion bars require a protection excursion query'))
  if (
    request.purpose === IntradaySnapshotPurpose.PositionCheckpoint &&
    (request.feed !== 'iex' || requestedSymbols.length !== 1 || end - start !== minuteMs)
  )
    return Result.fail(failure('request', 'position checkpoint requires one completed IEX minute and symbol'))
  if (
    request.purpose === IntradaySnapshotPurpose.BreadthRegime &&
    (request.feed !== 'iex' ||
      requestedSymbols.length === 0 ||
      observed < end ||
      request.candidateEvidencePolicy !== undefined ||
      request.benchmarkEvidencePolicy !== undefined)
  )
    return Result.fail(failure('request', 'breadth regime requires completed IEX bars without candidate policies'))
  if (
    request.candidateEvidencePolicy !== undefined &&
    (!candidateEvidencePolicyValues.has(request.candidateEvidencePolicy) ||
      request.candidateSymbols === undefined ||
      request.purpose !== undefined)
  ) {
    return Result.fail(failure('request', 'candidate evidence policy requires an independent decision query'))
  }
  if (
    request.benchmarkEvidencePolicy !== undefined &&
    ((request.benchmarkEvidencePolicy !== IntradayBenchmarkEvidencePolicy.CompletedBars &&
      !(
        request.benchmarkEvidencePolicy === IntradayBenchmarkEvidencePolicy.OptionalSpyBars &&
        request.feed === 'iex' &&
        request.benchmarkSymbols?.length === 1 &&
        request.benchmarkSymbols[0] === 'SPY' &&
        request.candidateSymbols?.includes('SPY') === false
      )) ||
      (request.feed !== 'us' && request.feed !== 'iex') ||
      request.candidateEvidencePolicy === undefined ||
      request.purpose !== undefined)
  )
    return Result.fail(failure('request', 'completed-bar benchmarks require an independent real-time decision query'))
  if (request.benchmarkSymbols !== undefined || request.benchmarkEvidencePolicy !== undefined) {
    const benchmarks = request.benchmarkSymbols ?? []
    if (
      request.benchmarkEvidencePolicy === undefined ||
      benchmarks.length === 0 ||
      !isCanonicalSortedUnique(benchmarks) ||
      !isSortedSubset(benchmarks, requestedSymbols)
    )
      return Result.fail(failure('request', 'completed-bar benchmarks require an explicit canonical symbol subset'))
  }
  if (request.candidateSymbols !== undefined) {
    if (
      request.purpose !== undefined ||
      request.symbols === undefined ||
      request.candidateSymbols.length === 0 ||
      !isCanonicalSortedUnique(request.candidateSymbols) ||
      !isSortedSubset(request.candidateSymbols, requestedSymbols)
    ) {
      return Result.fail(failure('request', 'independent candidates require a canonical decision subset'))
    }
  }
  if (request.universeId.length === 0 || request.universeId.trim() !== request.universeId) {
    return Result.fail(failure('request', 'intraday universe ID must be non-empty and canonical'))
  }
  const sourceTopics = Object.values(request.sourceTopics)
  if (
    sourceTopics.some((topic) => !sourceTopicPattern.test(topic)) ||
    new Set(sourceTopics).size !== (request.feed === 'us' ? 1 : sourceTopics.length)
  ) {
    return Result.fail(failure('request', 'intraday source topics must be non-empty, canonical, and distinct'))
  }
  const expectedDelayClass =
    request.feed === 'us'
      ? 'real_time_crypto'
      : request.feed === 'iex'
        ? 'real_time_exchange_only'
        : request.feed === 'sip'
          ? 'real_time_consolidated'
          : 'delayed_15m_consolidated'
  if (request.delayClass !== expectedDelayClass) {
    return Result.fail(failure('request', 'intraday feed and delay class do not match'))
  }
  return validateCalendar(request)
}

export const verifyIntradaySnapshotQuery = (
  query: IntradaySnapshotQuery,
): Result.Result<IntradaySnapshotQuery, IntradaySnapshotFailure> => {
  if (verifiedQueries.has(query)) return Result.succeed(query)
  return Result.flatMap(validateQuery(query), (calendar) => {
    const frozen = Object.freeze({
      ...query,
      calendar,
      universe: Object.freeze([...query.universe]),
      ...(query.symbols === undefined ? {} : { symbols: Object.freeze([...query.symbols]) }),
      ...(query.candidateSymbols === undefined ? {} : { candidateSymbols: Object.freeze([...query.candidateSymbols]) }),
      ...(query.benchmarkSymbols === undefined ? {} : { benchmarkSymbols: Object.freeze([...query.benchmarkSymbols]) }),
      sourceTopics: Object.freeze({ ...query.sourceTopics }),
    })
    return Result.map(validateQuery(frozen), () => {
      verifiedQueries.add(frozen)
      return frozen
    })
  })
}

const parseNumericField = (value: string | number, positive: boolean): number => {
  const parsed = typeof value === 'number' ? value : numericStringPattern.test(value) ? Number(value) : Number.NaN
  return Number.isFinite(parsed) && (positive ? parsed > 0 : parsed >= 0) ? parsed : Number.NaN
}

const invalidNumericField = (field: string, positive: boolean): IntradaySnapshotFailure =>
  failure('rows', `intraday ${field} must be ${positive ? 'positive' : 'non-negative'} and finite`)

const booleanValue = (value: 0 | 1 | '0' | '1'): boolean => value === 1 || value === '1'

const normalizeWatermark = (
  row: IntradayArchiveWatermarkRow,
): Result.Result<IntradayArchiveWatermark, IntradaySnapshotFailure> => {
  const sourcePartition = typeof row.source_partition === 'number' ? row.source_partition : Number(row.source_partition)
  const offset = row.inclusive_last_offset
  if (!Number.isSafeInteger(sourcePartition) || sourcePartition < 0 || sourcePartition > maximumNonNegativeInt32) {
    return Result.fail(failure('watermark', 'intraday archive watermark partition is outside Kafka Int32'))
  }
  if (!isCanonicalNonNegativeInt64(offset)) {
    return Result.fail(failure('watermark', 'intraday archive watermark offset must be a canonical Kafka Int64'))
  }
  return Result.succeed(
    Object.freeze({
      sourceTopic: row.source_topic,
      sourcePartition,
      inclusiveLastOffset: offset,
    }),
  )
}

const compareWatermarks = (left: IntradayArchiveWatermark, right: IntradayArchiveWatermark): number =>
  compareCanonicalText(left.sourceTopic, right.sourceTopic) || left.sourcePartition - right.sourcePartition

const validateWatermarks = (
  query: IntradaySnapshotQuery,
  watermarks: readonly IntradayArchiveWatermark[],
): Result.Result<readonly IntradayArchiveWatermark[], IntradaySnapshotFailure> => {
  const expectedTopics = Object.values(query.sourceTopics).toSorted(compareCanonicalText)
  const ordered = watermarks.toSorted(compareWatermarks)
  const seen = new Set<string>()
  for (const watermark of ordered) {
    if (!expectedTopics.includes(watermark.sourceTopic)) {
      return Result.fail(failure('watermark', 'intraday archive watermark names an unexpected source topic'))
    }
    if (
      !Number.isSafeInteger(watermark.sourcePartition) ||
      watermark.sourcePartition < 0 ||
      watermark.sourcePartition > maximumNonNegativeInt32 ||
      !isCanonicalNonNegativeInt64(watermark.inclusiveLastOffset)
    ) {
      return Result.fail(failure('watermark', 'intraday archive watermark is outside its canonical domain'))
    }
    const key = `${watermark.sourceTopic}\u0000${watermark.sourcePartition}`
    if (seen.has(key)) return Result.fail(failure('watermark', 'intraday archive watermark is duplicated', { key }))
    seen.add(key)
  }
  if (expectedTopics.some((topic) => !ordered.some((watermark) => watermark.sourceTopic === topic))) {
    return Result.fail(failure('watermark', 'intraday archive version does not cover every source topic'))
  }
  if (ordered.some((watermark, index) => watermark !== watermarks[index])) {
    return Result.fail(failure('watermark', 'intraday archive watermarks must use canonical topic-partition order'))
  }
  return Result.succeed(Object.freeze(ordered))
}

export const verifyIntradayArchiveWatermarks = (
  query: IntradaySnapshotQuery,
  rows: readonly unknown[],
): Result.Result<readonly IntradayArchiveWatermark[], IntradaySnapshotFailure> =>
  Result.gen(function* () {
    yield* validateQuery(query)
    const decoded = yield* decodeIntradayArchiveWatermarkRows(rows)
    const watermarks = yield* Result.all(decoded.map(normalizeWatermark))
    return yield* validateWatermarks(query, watermarks)
  })

export const verifyIntradaySnapshotRequest = (
  request: IntradaySnapshotRequest,
): Result.Result<IntradaySnapshotRequest, IntradaySnapshotFailure> => {
  if (verifiedRequests.has(request)) return Result.succeed(request)
  return Result.gen(function* () {
    const calendar = yield* validateQuery(request)
    yield* validateWatermarks(request, request.archiveWatermarks)
    const frozen = Object.freeze({
      ...request,
      calendar,
      universe: Object.freeze([...request.universe]),
      ...(request.symbols === undefined ? {} : { symbols: Object.freeze([...request.symbols]) }),
      ...(request.candidateSymbols === undefined
        ? {}
        : { candidateSymbols: Object.freeze([...request.candidateSymbols]) }),
      ...(request.benchmarkSymbols === undefined
        ? {}
        : { benchmarkSymbols: Object.freeze([...request.benchmarkSymbols]) }),
      sourceTopics: Object.freeze({ ...request.sourceTopics }),
      archiveWatermarks: Object.freeze(request.archiveWatermarks.map((watermark) => Object.freeze({ ...watermark }))),
    })
    yield* validateQuery(frozen)
    yield* validateWatermarks(frozen, frozen.archiveWatermarks)
    verifiedRequests.add(frozen)
    return frozen
  })
}

const parseRowSourcePartition = (
  row: IntradayBarRow | IntradayQuoteRow | IntradayTradeRow,
): number | IntradaySnapshotFailure => {
  const sourcePartition = typeof row.source_partition === 'number' ? row.source_partition : Number(row.source_partition)
  if (!Number.isSafeInteger(sourcePartition) || sourcePartition < 0 || sourcePartition > maximumNonNegativeInt32) {
    return failure('lineage', 'intraday source partition must be a non-negative Kafka Int32')
  }
  if (!isCanonicalNonNegativeInt64(row.source_offset)) {
    return failure('lineage', 'intraday source offset must be a canonical Kafka Int64')
  }
  return sourcePartition
}

const normalizedIdentity = (
  row: IntradayBarRow | IntradayQuoteRow | IntradayTradeRow,
  sourcePartition: number,
): IntradayRecordIdentity => ({
  provider: row.provider,
  universeId: row.universe_id,
  universeSymbolHash: row.universe_symbol_hash,
  feed: row.feed,
  marketSession: row.market_session,
  delayClass: row.delay_class,
  symbol: row.symbol,
  eventAt: row.event_at,
  ingestedAt: row.ingested_at,
  sourceTopic: row.source_topic,
  sourcePartition,
  sourceOffset: row.source_offset,
  schemaVersion: 1,
  ...(row.native_payload === undefined ? {} : { nativePayload: row.native_payload }),
})

export const normalizeBar = (row: IntradayBarRow): Result.Result<IntradayBar, IntradaySnapshotFailure> => {
  const sourcePartition = parseRowSourcePartition(row)
  if (typeof sourcePartition !== 'number') return Result.fail(sourcePartition)
  const open = parseNumericField(row.open, true)
  if (Number.isNaN(open)) return Result.fail(invalidNumericField('bar open', true))
  const high = parseNumericField(row.high, true)
  if (Number.isNaN(high)) return Result.fail(invalidNumericField('bar high', true))
  const low = parseNumericField(row.low, true)
  if (Number.isNaN(low)) return Result.fail(invalidNumericField('bar low', true))
  const close = parseNumericField(row.close, true)
  if (Number.isNaN(close)) return Result.fail(invalidNumericField('bar close', true))
  const volume = parseNumericField(row.volume, false)
  if (Number.isNaN(volume)) return Result.fail(invalidNumericField('bar volume', false))
  let vwap: number | null
  if (row.vwap === null) {
    vwap = null
  } else {
    const parsedVwap = parseNumericField(row.vwap, true)
    if (Number.isNaN(parsedVwap)) return Result.fail(invalidNumericField('bar VWAP', true))
    vwap = parsedVwap
  }
  if (row.trade_count !== null && !isCanonicalNonNegativeInt64(row.trade_count)) {
    return Result.fail(failure('rows', 'intraday bar trade count must be a canonical non-negative Int64'))
  }
  if (high < Math.max(open, low, close) || low > Math.min(open, high, close)) {
    return Result.fail(failure('rows', 'intraday bar OHLC values are inconsistent'))
  }
  if (vwap !== null && (vwap < low || vwap > high)) {
    return Result.fail(failure('rows', 'intraday bar VWAP must remain within its low/high range'))
  }
  return Result.succeed(
    Object.freeze({
      ...normalizedIdentity(row, sourcePartition),
      channel: row.channel,
      final: booleanValue(row.is_final),
      open,
      high,
      low,
      close,
      volume,
      vwap,
      tradeCount: row.trade_count,
    }),
  )
}

export const normalizeQuote = (row: IntradayQuoteRow): Result.Result<IntradayQuote, IntradaySnapshotFailure> => {
  const sourcePartition = parseRowSourcePartition(row)
  if (typeof sourcePartition !== 'number') return Result.fail(sourcePartition)
  const bidPrice = parseNumericField(row.bid_price, false)
  if (Number.isNaN(bidPrice)) return Result.fail(invalidNumericField('quote bid price', false))
  const bidSize = parseNumericField(row.bid_size, false)
  if (Number.isNaN(bidSize)) return Result.fail(invalidNumericField('quote bid size', false))
  const askPrice = parseNumericField(row.ask_price, false)
  if (Number.isNaN(askPrice)) return Result.fail(invalidNumericField('quote ask price', false))
  const askSize = parseNumericField(row.ask_size, false)
  if (Number.isNaN(askSize)) return Result.fail(invalidNumericField('quote ask size', false))
  if (bidPrice > 0 && askPrice > 0 && bidPrice > askPrice) {
    return Result.fail(failure('rows', 'intraday quote is crossed'))
  }
  return Result.succeed(
    Object.freeze({
      ...normalizedIdentity(row, sourcePartition),
      bidPrice,
      bidSize,
      askPrice,
      askSize,
    }),
  )
}

export const normalizeTrade = (row: IntradayTradeRow): Result.Result<IntradayTrade, IntradaySnapshotFailure> => {
  const sourcePartition = parseRowSourcePartition(row)
  if (typeof sourcePartition !== 'number') return Result.fail(sourcePartition)
  const price = parseNumericField(row.price, true)
  if (Number.isNaN(price)) return Result.fail(invalidNumericField('trade price', true))
  const size = parseNumericField(row.size, true)
  if (Number.isNaN(size)) return Result.fail(invalidNumericField('trade size', true))
  return Result.succeed(
    Object.freeze({
      ...normalizedIdentity(row, sourcePartition),
      price,
      size,
    }),
  )
}

const compareOffsets = (left: string, right: string): number => {
  if (left === right) return 0
  if (isCanonicalUnsignedInt(left) && isCanonicalUnsignedInt(right)) {
    if (left.length !== right.length) return left.length < right.length ? -1 : 1
    return left < right ? -1 : left > right ? 1 : 0
  }
  const leftOffset = BigInt(left)
  const rightOffset = BigInt(right)
  if (leftOffset < rightOffset) return -1
  if (leftOffset > rightOffset) return 1
  return 0
}

const isOffsetGreater = (left: string, rightText: string, rightBig: bigint): boolean => {
  if (isCanonicalUnsignedInt(left)) {
    if (left.length !== rightText.length) return left.length > rightText.length
    return left > rightText
  }
  return BigInt(left) > rightBig
}

export const compareRecords = (
  left: IntradayBar | IntradayQuote | IntradayTrade,
  right: IntradayBar | IntradayQuote | IntradayTrade,
): number =>
  compareIntradayInstants(left.eventAt, right.eventAt) ||
  compareCanonicalText(left.symbol, right.symbol) ||
  compareCanonicalText(left.sourceTopic, right.sourceTopic) ||
  left.sourcePartition - right.sourcePartition ||
  compareOffsets(left.sourceOffset, right.sourceOffset)

export const validateIdentity = (
  request: IntradaySnapshotQuery,
  records: readonly (IntradayBar | IntradayQuote | IntradayTrade)[],
  eventWindowEndAt: string,
  inclusiveEnd: boolean,
  sourceWatermarks?: readonly IntradayArchiveWatermark[],
  clockSkewMs = 0,
): Result.Result<void, IntradaySnapshotFailure> => {
  const symbols = new Set(intradaySnapshotSymbols(request))
  const universeId = request.universeId
  const universeSymbolHash = request.universeSymbolHash
  const feed = request.feed
  const delayClass = request.delayClass
  const isIex = feed === 'iex'
  const fixedSession = feed === 'us' ? 'continuous' : 'regular'
  const hasWatermarks = sourceWatermarks !== undefined
  let watermarkByTopic: Map<string, Map<number, { readonly text: string; readonly big: bigint }>> | undefined
  if (hasWatermarks) {
    watermarkByTopic = new Map()
    for (let index = 0; index < sourceWatermarks.length; index++) {
      const watermark = sourceWatermarks[index]!
      let byPartition = watermarkByTopic.get(watermark.sourceTopic)
      if (byPartition === undefined) {
        byPartition = new Map()
        watermarkByTopic.set(watermark.sourceTopic, byPartition)
      }
      const big = BigInt(watermark.inclusiveLastOffset)
      byPartition.set(watermark.sourcePartition, { text: String(big), big })
    }
  }
  const baseMs = parseCanonicalUtcMillis(request.rangeStartAt)
  const skewSafe = Number.isSafeInteger(clockSkewMs) && Math.abs(clockSkewMs) <= 86_400_000
  const eventEndRel = Number.isFinite(baseMs) ? intradayInstantRelativeNanos(eventWindowEndAt, baseMs) : Number.NaN
  const observedRel = Number.isFinite(baseMs) ? intradayInstantRelativeNanos(request.observedAt, baseMs) : Number.NaN
  const fastTime = skewSafe && Number.isFinite(baseMs) && Number.isFinite(eventEndRel) && Number.isFinite(observedRel)
  const skewNanosNum = skewSafe ? clockSkewMs * 1_000_000 : 0
  let start: bigint | undefined
  let eventEnd: bigint | undefined
  let observed: bigint | undefined
  let skew: bigint | undefined
  let lastEventAt = ''
  let lastEventSession: ReturnType<typeof intradayEquityClockSession> = null
  let lastEventRel = Number.NaN
  let lastWatermarkTopic = ''
  let lastWatermarkPartition = -1
  let lastWatermarkEntry: { readonly text: string; readonly big: bigint } | undefined
  const length = records.length
  for (let index = 0; index < length; index++) {
    const record = records[index]!
    const eventAtStr = record.eventAt
    const sameEvent = eventAtStr === lastEventAt
    let eventSession: ReturnType<typeof intradayEquityClockSession> | 'continuous'
    if (isIex) {
      if (sameEvent) {
        eventSession = lastEventSession
      } else {
        eventSession = intradayEquityClockSession(eventAtStr)
        lastEventAt = eventAtStr
        lastEventSession = eventSession
        lastEventRel = fastTime ? intradayInstantRelativeNanos(eventAtStr, baseMs) : Number.NaN
      }
    } else {
      eventSession = fixedSession
    }
    if (
      record.universeId !== universeId ||
      record.universeSymbolHash !== universeSymbolHash ||
      record.feed !== feed ||
      record.marketSession !== eventSession ||
      record.delayClass !== delayClass ||
      !symbols.has(record.symbol)
    ) {
      return Result.fail(
        failure('identity', 'intraday row identity does not match the requested feed and universe', {
          symbol: record.symbol,
          sourceTopic: record.sourceTopic,
          sourcePartition: record.sourcePartition,
          sourceOffset: record.sourceOffset,
        }),
      )
    }
    let watermarkEntry: { readonly text: string; readonly big: bigint } | undefined
    if (hasWatermarks) {
      const topic = record.sourceTopic
      const partition = record.sourcePartition
      if (topic === lastWatermarkTopic && partition === lastWatermarkPartition) {
        watermarkEntry = lastWatermarkEntry
      } else {
        watermarkEntry = watermarkByTopic!.get(topic)?.get(partition)
        lastWatermarkTopic = topic
        lastWatermarkPartition = partition
        lastWatermarkEntry = watermarkEntry
      }
    }
    let outOfBounds: boolean
    if (fastTime) {
      let eventRel: number
      if (isIex && sameEvent) {
        eventRel = lastEventRel
      } else if (!isIex && sameEvent) {
        eventRel = lastEventRel
      } else {
        eventRel = intradayInstantRelativeNanos(eventAtStr, baseMs)
        if (!isIex) {
          lastEventAt = eventAtStr
          lastEventRel = eventRel
        }
      }
      const ingestedRel = intradayInstantRelativeNanos(record.ingestedAt, baseMs)
      if (Number.isFinite(eventRel) && Number.isFinite(ingestedRel)) {
        outOfBounds =
          eventRel < 0 ||
          (inclusiveEnd ? eventRel > eventEndRel : eventRel >= eventEndRel) ||
          ingestedRel + skewNanosNum < eventRel ||
          ingestedRel > observedRel + skewNanosNum
      } else {
        const eventAt = intradayInstantNanos(eventAtStr)
        const ingestedAt = intradayInstantNanos(record.ingestedAt)
        start ??= intradayInstantNanos(request.rangeStartAt)
        eventEnd ??= intradayInstantNanos(eventWindowEndAt)
        observed ??= intradayInstantNanos(request.observedAt)
        skew ??= millisecondsAsNanos(clockSkewMs)
        outOfBounds =
          eventAt < start ||
          (inclusiveEnd ? eventAt > eventEnd : eventAt >= eventEnd) ||
          ingestedAt + skew < eventAt ||
          ingestedAt > observed + skew
      }
    } else {
      const eventAt = intradayInstantNanos(eventAtStr)
      const ingestedAt = intradayInstantNanos(record.ingestedAt)
      start ??= intradayInstantNanos(request.rangeStartAt)
      eventEnd ??= intradayInstantNanos(eventWindowEndAt)
      observed ??= intradayInstantNanos(request.observedAt)
      skew ??= millisecondsAsNanos(clockSkewMs)
      outOfBounds =
        eventAt < start ||
        (inclusiveEnd ? eventAt > eventEnd : eventAt >= eventEnd) ||
        ingestedAt + skew < eventAt ||
        ingestedAt > observed + skew
    }
    if (
      outOfBounds ||
      (hasWatermarks &&
        (watermarkEntry === undefined || isOffsetGreater(record.sourceOffset, watermarkEntry.text, watermarkEntry.big)))
    ) {
      return Result.fail(
        failure('ordering', 'intraday row falls outside the event-time and ingestion-time bounds', {
          symbol: record.symbol,
          sourceTopic: record.sourceTopic,
          sourcePartition: record.sourcePartition,
          sourceOffset: record.sourceOffset,
          eventAt: record.eventAt,
          ingestedAt: record.ingestedAt,
          watermark: watermarkEntry === undefined ? null : watermarkEntry.text,
        }),
      )
    }
  }
  return Result.succeed(undefined)
}

export const validateBarStructure = (
  request: IntradaySnapshotQuery,
  bars: readonly IntradayBar[],
  clockSkewMs = 0,
): Result.Result<void, IntradaySnapshotFailure> => {
  const rangeStartMs = parseCanonicalUtcMillis(request.rangeStartAt)
  const rangeEndMs = parseCanonicalUtcMillis(request.rangeEndAt)
  const rangeMinutes =
    (Number.isFinite(rangeStartMs) && Number.isFinite(rangeEndMs)
      ? rangeEndMs - rangeStartMs
      : epoch(request.rangeEndAt) - epoch(request.rangeStartAt)) / minuteMs
  const maximumCount = intradaySnapshotSymbols(request).length * rangeMinutes
  const minDelayMs = (request.delayClass === 'delayed_15m_consolidated' ? 15 * minuteMs : 0) + minuteMs - clockSkewMs
  const minuteNanosNum = 60_000_000_000
  const minDelayNanosNum = minDelayMs * 1_000_000
  const useFastTime =
    Number.isFinite(rangeStartMs) && Number.isSafeInteger(minDelayMs) && Math.abs(minDelayMs) <= 86_400_000
  const useGrid = useFastTime && Number.isSafeInteger(rangeMinutes) && rangeMinutes > 0 && rangeMinutes <= 1440
  const gridBySymbol = useGrid ? new Map<string, Uint8Array>() : undefined
  let observedFallback: Map<string, Set<bigint>> | undefined
  let rangeStart: bigint | undefined
  let minimumAvailabilityDelay: bigint | undefined
  const minuteNanos = 60_000_000_000n
  let lastEventAt = ''
  let lastEventRel = Number.NaN
  let lastMinuteIndex = -1
  let lastAligned = false
  const length = bars.length
  for (let index = 0; index < length; index++) {
    const bar = bars[index]!
    if (!bar.final) {
      return Result.fail(
        failure('freshness', 'intraday snapshot contains a non-final bar revision', {
          symbol: bar.symbol,
          eventAt: bar.eventAt,
          sourceOffset: bar.sourceOffset,
        }),
      )
    }
    const eventAtStr = bar.eventAt
    if (useFastTime) {
      let eventRel: number
      let minuteIndex: number
      let aligned: boolean
      if (eventAtStr === lastEventAt) {
        eventRel = lastEventRel
        minuteIndex = lastMinuteIndex
        aligned = lastAligned
      } else {
        eventRel = intradayInstantRelativeNanos(eventAtStr, rangeStartMs)
        aligned = Number.isFinite(eventRel) && eventRel % minuteNanosNum === 0
        minuteIndex = aligned ? eventRel / minuteNanosNum : -1
        lastEventAt = eventAtStr
        lastEventRel = eventRel
        lastMinuteIndex = minuteIndex
        lastAligned = aligned
      }
      const ingestedRel = intradayInstantRelativeNanos(bar.ingestedAt, rangeStartMs)
      if (Number.isFinite(eventRel) && Number.isFinite(ingestedRel)) {
        const pubDelayRel = ingestedRel - eventRel
        if (pubDelayRel < minDelayNanosNum) {
          minimumAvailabilityDelay ??= millisecondsAsNanos(minDelayMs)
          return Result.fail(
            new IntradaySnapshotFailure({
              reason: 'freshness',
              message: 'intraday bar does not match its declared feed delay and finalization window',
              ingestionDelayDirection: IntradayIngestionDelayDirection.BelowMinimum,
              facts: {
                symbol: bar.symbol,
                sourceTopic: bar.sourceTopic,
                delayClass: request.delayClass,
                eventAt: bar.eventAt,
                ingestedAt: bar.ingestedAt,
                publicationDelayMs: pubDelayRel / 1_000_000,
                minimumPublicationDelayMs: Number(minimumAvailabilityDelay) / 1_000_000,
              },
            }),
          )
        }
        if (!aligned) {
          return Result.fail(
            failure('coverage', 'intraday bar is not aligned to the requested one-minute grid', {
              symbol: bar.symbol,
              eventAt: bar.eventAt,
            }),
          )
        }
        if (gridBySymbol !== undefined && minuteIndex >= 0 && minuteIndex < rangeMinutes) {
          let grid = gridBySymbol.get(bar.symbol)
          if (grid === undefined) {
            grid = new Uint8Array(rangeMinutes)
            gridBySymbol.set(bar.symbol, grid)
          }
          if (grid[minuteIndex] !== 0) {
            return Result.fail(
              failure('coverage', 'intraday snapshot duplicates a one-minute bar', {
                symbol: bar.symbol,
                eventAt: bar.eventAt,
              }),
            )
          }
          grid[minuteIndex] = 1
          continue
        }
      }
    }
    const ingestedAt = intradayInstantNanos(bar.ingestedAt)
    const eventAt = intradayInstantNanos(eventAtStr)
    rangeStart ??= intradayInstantNanos(request.rangeStartAt)
    minimumAvailabilityDelay ??= millisecondsAsNanos(minDelayMs)
    const publicationDelay = ingestedAt - eventAt
    if (publicationDelay < minimumAvailabilityDelay) {
      return Result.fail(
        new IntradaySnapshotFailure({
          reason: 'freshness',
          message: 'intraday bar does not match its declared feed delay and finalization window',
          ingestionDelayDirection: IntradayIngestionDelayDirection.BelowMinimum,
          facts: {
            symbol: bar.symbol,
            sourceTopic: bar.sourceTopic,
            delayClass: request.delayClass,
            eventAt: bar.eventAt,
            ingestedAt: bar.ingestedAt,
            publicationDelayMs: Number(publicationDelay) / 1_000_000,
            minimumPublicationDelayMs: Number(minimumAvailabilityDelay) / 1_000_000,
          },
        }),
      )
    }
    if ((eventAt - rangeStart) % minuteNanos !== 0n) {
      return Result.fail(
        failure('coverage', 'intraday bar is not aligned to the requested one-minute grid', {
          symbol: bar.symbol,
          eventAt: bar.eventAt,
        }),
      )
    }
    observedFallback ??= new Map()
    let observedMinutes = observedFallback.get(bar.symbol)
    if (observedMinutes === undefined) {
      observedMinutes = new Set()
      observedFallback.set(bar.symbol, observedMinutes)
    }
    if (observedMinutes.has(eventAt)) {
      return Result.fail(
        failure('coverage', 'intraday snapshot duplicates a one-minute bar', {
          symbol: bar.symbol,
          eventAt: bar.eventAt,
        }),
      )
    }
    observedMinutes.add(eventAt)
  }
  if (bars.length > maximumCount) {
    return Result.fail(
      failure('coverage', 'intraday snapshot exceeds the requested one-minute bar grid', {
        maximumCount,
        observedCount: bars.length,
      }),
    )
  }
  return Result.succeed(undefined)
}

export const validateBarCoverage = (
  request: IntradaySnapshotQuery,
  bars: readonly IntradayBar[],
  clockSkewMs = 0,
): Result.Result<void, IntradaySnapshotFailure> => {
  const completedSymbols = new Set<string>()
  const rangeEndMs = parseCanonicalUtcMillis(request.rangeEndAt)
  const completionMs = Number.isFinite(rangeEndMs) ? rangeEndMs - minuteMs : Number.NaN
  let completionEventAt: bigint | undefined
  let lastEventAt = ''
  let lastEventRel = Number.NaN
  const length = bars.length
  for (let index = 0; index < length; index++) {
    const bar = bars[index]!
    // Historical inputs retain their actual recovery time. Only the current completed
    // minute needs timely publication; executable quote freshness is checked separately.
    const eventAtStr = bar.eventAt
    if (Number.isFinite(completionMs)) {
      let eventRel: number
      if (eventAtStr === lastEventAt) {
        eventRel = lastEventRel
      } else {
        eventRel = intradayInstantRelativeNanos(eventAtStr, completionMs)
        lastEventAt = eventAtStr
        lastEventRel = eventRel
      }
      if (Number.isFinite(eventRel) && eventRel < 0) continue
    }
    const eventAt = intradayInstantNanos(eventAtStr)
    completionEventAt ??= intradayInstantNanos(request.rangeEndAt) - 60_000_000_000n
    if (eventAt < completionEventAt) continue
    const maximumAvailabilityDelay = millisecondsAsNanos(maximumBarPublicationDelayMs(bar) + clockSkewMs)
    const publicationDelay = intradayInstantNanos(bar.ingestedAt) - eventAt
    if (publicationDelay > maximumAvailabilityDelay) {
      return Result.fail(
        new IntradaySnapshotFailure({
          reason: 'freshness',
          message: 'intraday bar does not match its declared feed delay and finalization window',
          ingestionDelayDirection: IntradayIngestionDelayDirection.AboveMaximum,
          facts: {
            symbol: bar.symbol,
            sourceTopic: bar.sourceTopic,
            delayClass: request.delayClass,
            eventAt: bar.eventAt,
            ingestedAt: bar.ingestedAt,
            publicationDelayMs: Number(publicationDelay) / 1_000_000,
            maximumPublicationDelayMs: Number(maximumAvailabilityDelay) / 1_000_000,
          },
        }),
      )
    }
    if (eventAt === completionEventAt) completedSymbols.add(bar.symbol)
  }
  if (request.purpose === undefined) {
    const symbols = intradaySnapshotSymbols(request)
    for (let index = 0; index < symbols.length; index++) {
      const symbol = symbols[index]!
      if (!usesOptionalSpyBars(request, symbol) && !completedSymbols.has(symbol)) {
        return Result.fail(
          failure('not-ready', 'intraday snapshot lacks a per-symbol range-completion bar', {
            symbol,
            eventAt: new Date(epoch(request.rangeEndAt) - minuteMs).toISOString(),
          }),
        )
      }
    }
  }
  return Result.succeed(undefined)
}

export const validateSourceTopics = (
  request: IntradaySnapshotQuery,
  bars: readonly IntradayBar[],
  quotes: readonly IntradayQuote[],
  trades: readonly IntradayTrade[],
): Result.Result<void, IntradaySnapshotFailure> => {
  const mismatched =
    bars.find((record) => record.sourceTopic !== request.sourceTopics.bars) ??
    quotes.find((record) => record.sourceTopic !== request.sourceTopics.quotes) ??
    trades.find((record) => record.sourceTopic !== request.sourceTopics.trades)
  return mismatched === undefined
    ? Result.succeed(undefined)
    : Result.fail(
        failure('identity', 'intraday row came from an unexpected source topic', {
          sourceTopic: mismatched.sourceTopic,
          sourcePartition: mismatched.sourcePartition,
          sourceOffset: mismatched.sourceOffset,
        }),
      )
}

const validateArchiveProgress = (
  requested: readonly IntradayArchiveWatermark[],
  actual: readonly IntradayArchiveWatermark[],
): Result.Result<void, IntradaySnapshotFailure> => {
  const watermarkKey = (watermark: IntradayArchiveWatermark): string =>
    `${watermark.sourceTopic}\u0000${watermark.sourcePartition}`
  const actualByPartition = new Map(actual.map((watermark) => [watermarkKey(watermark), watermark]))
  const missingPartitions = requested.filter((watermark) => !actualByPartition.has(watermarkKey(watermark)))
  if (missingPartitions.length > 0) {
    return Result.fail(
      failure('watermark', 'intraday archive partition topology changed after version capture', {
        missingPartitions: missingPartitions.map(({ sourceTopic, sourcePartition }) => ({
          sourceTopic,
          sourcePartition,
        })),
      }),
    )
  }
  const requestedPartitions = new Set(requested.map(watermarkKey))
  const addedPartitions = actual.filter((watermark) => !requestedPartitions.has(watermarkKey(watermark)))
  if (addedPartitions.length > 0) {
    return Result.fail(
      failure('not-ready', 'intraday archive gained partitions after version capture', {
        addedPartitions: addedPartitions.map(({ sourceTopic, sourcePartition }) => ({ sourceTopic, sourcePartition })),
      }),
    )
  }
  for (const expected of requested) {
    const observed = actualByPartition.get(watermarkKey(expected))
    if (observed === undefined) {
      return Result.fail(failure('watermark', 'intraday archive partition topology changed after version capture'))
    }
    if (BigInt(observed.inclusiveLastOffset) < BigInt(expected.inclusiveLastOffset)) {
      return Result.fail(
        failure('watermark', 'intraday archive has not materialized the captured source offset', {
          sourceTopic: expected.sourceTopic,
          sourcePartition: expected.sourcePartition,
          expectedOffset: expected.inclusiveLastOffset,
          observedOffset: observed.inclusiveLastOffset,
        }),
      )
    }
  }
  return Result.succeed(undefined)
}

const checkSymbolBarCoverage = (
  request: IntradaySnapshotQuery,
  symbol: string,
  symbolBars: readonly IntradayBar[],
  completionEventAt: bigint,
  clockSkewMs: number,
): Result.Result<void, IntradaySnapshotFailure> => {
  let completed = false
  for (let index = 0; index < symbolBars.length; index++) {
    const bar = symbolBars[index]!
    const eventAt = intradayInstantNanos(bar.eventAt)
    if (eventAt < completionEventAt) continue
    const maximumAvailabilityDelay = millisecondsAsNanos(maximumBarPublicationDelayMs(bar) + clockSkewMs)
    const publicationDelay = intradayInstantNanos(bar.ingestedAt) - eventAt
    if (publicationDelay > maximumAvailabilityDelay) {
      return Result.fail(
        new IntradaySnapshotFailure({
          reason: 'freshness',
          message: 'intraday bar does not match its declared feed delay and finalization window',
          ingestionDelayDirection: IntradayIngestionDelayDirection.AboveMaximum,
          facts: {
            symbol: bar.symbol,
            sourceTopic: bar.sourceTopic,
            delayClass: request.delayClass,
            eventAt: bar.eventAt,
            ingestedAt: bar.ingestedAt,
            publicationDelayMs: Number(publicationDelay) / 1_000_000,
            maximumPublicationDelayMs: Number(maximumAvailabilityDelay) / 1_000_000,
          },
        }),
      )
    }
    if (eventAt === completionEventAt) completed = true
  }
  if (request.purpose === undefined && !usesOptionalSpyBars(request, symbol) && !completed) {
    return Result.fail(
      failure('not-ready', 'intraday snapshot lacks a per-symbol range-completion bar', {
        symbol,
        eventAt: new Date(epoch(request.rangeEndAt) - minuteMs).toISOString(),
      }),
    )
  }
  return Result.succeed(undefined)
}

const checkSymbolQuoteEvidence = (
  request: IntradaySnapshotQuery,
  symbol: string,
  quote: IntradayQuote | undefined,
  trade: IntradayTrade | undefined,
  isCandidate: boolean,
  rangeEndNanos: bigint,
  maxQuoteAgeNanos: bigint,
  minimumDelay: bigint,
  maximumDelay: bigint,
): Result.Result<void, IntradaySnapshotFailure> => {
  const windowTrade = usesWindowTradeEvidence(request, symbol)
  const quoteAge = quote === undefined ? undefined : intradayAgeNanos(request.observedAt, quote.eventAt)
  const freshPricingQuote =
    request.purpose !== undefined && quoteAge !== undefined && quoteAge >= 0n && quoteAge <= maxQuoteAgeNanos
  if (
    quote === undefined ||
    (!windowTrade && intradayInstantNanos(quote.eventAt) < rangeEndNanos && !freshPricingQuote)
  ) {
    return Result.fail(
      failure(
        'not-ready',
        windowTrade
          ? 'intraday snapshot lacks a quote for candidate symbol'
          : 'intraday snapshot lacks a post-range quote for every symbol',
        {
          symbol,
        },
      ),
    )
  }
  if (quote.bidPrice === 0 || quote.askPrice === 0)
    return Result.fail(failure('not-ready', 'intraday quote has a withdrawn bid or ask side', { symbol }))
  if (
    request.purpose === undefined &&
    !usesOptionalTradeEvidence(request, symbol) &&
    (trade === undefined || (!windowTrade && intradayInstantNanos(trade.eventAt) < rangeEndNanos))
  ) {
    return Result.fail(
      failure(
        'not-ready',
        windowTrade
          ? `intraday snapshot lacks a trade for ${isCandidate ? 'candidate' : 'benchmark'} symbol`
          : 'intraday snapshot lacks a post-range trade for every symbol',
        { symbol },
      ),
    )
  }
  if (windowTrade && !isCandidate && quoteAge! > maxQuoteAgeNanos) {
    return Result.fail(
      failure('freshness', 'intraday quote exceeds the decision-time freshness bound', {
        symbol,
        sourceTopic: quote.sourceTopic,
        eventAt: quote.eventAt,
        observedAt: request.observedAt,
        maximumQuoteAgeMs: request.maximumQuoteAgeMs,
      }),
    )
  }
  const evidenceCount = request.purpose === undefined && trade !== undefined ? 2 : 1
  for (let index = 0; index < evidenceCount; index++) {
    const evidence = index === 0 ? quote : trade!
    const availabilityDelay = intradayAgeNanos(evidence.ingestedAt, evidence.eventAt)
    if (availabilityDelay < minimumDelay || availabilityDelay > maximumDelay) {
      return Result.fail(
        new IntradaySnapshotFailure({
          reason: 'freshness',
          message: 'intraday evidence does not match its declared feed delay',
          ingestionDelayDirection:
            availabilityDelay < minimumDelay
              ? IntradayIngestionDelayDirection.BelowMinimum
              : IntradayIngestionDelayDirection.AboveMaximum,
          facts: {
            symbol,
            sourceTopic: evidence.sourceTopic,
            delayClass: request.delayClass,
            eventAt: evidence.eventAt,
            ingestedAt: evidence.ingestedAt,
          },
        }),
      )
    }
  }
  return Result.succeed(undefined)
}

export const latestQuotes = (
  request: IntradaySnapshotQuery,
  quotes: readonly IntradayQuote[],
  trades: readonly IntradayTrade[],
  clockSkewMs = 0,
): Result.Result<Readonly<Record<string, IntradayQuote>>, IntradaySnapshotFailure> => {
  const latest: Record<string, IntradayQuote> = {}
  const latestTrades: Record<string, IntradayTrade> = {}
  for (let index = 0; index < quotes.length; index++) {
    const quote = quotes[index]!
    latest[quote.symbol] = quote
  }
  for (let index = 0; index < trades.length; index++) {
    const trade = trades[index]!
    latestTrades[trade.symbol] = trade
  }
  const expectedDelayMs = request.delayClass === 'delayed_15m_consolidated' ? 15 * minuteMs : 0
  const minimumDelay = millisecondsAsNanos(expectedDelayMs) - BigInt(clockSkewMs) * 1_000_000n
  const maximumDelay = millisecondsAsNanos(expectedDelayMs + request.maximumQuoteAgeMs + clockSkewMs)
  const rangeEndNanos = intradayInstantNanos(request.rangeEndAt)
  const maxQuoteAgeNanos = millisecondsAsNanos(request.maximumQuoteAgeMs)
  const candidateSet = request.candidateSymbols === undefined ? undefined : new Set(request.candidateSymbols)
  const symbols = intradaySnapshotSymbols(request)
  for (let index = 0; index < symbols.length; index++) {
    const symbol = symbols[index]!
    if (
      request.purpose === IntradaySnapshotPurpose.BreadthRegime ||
      usesCompletedBarBenchmark(request, symbol) ||
      usesOptionalSpyBars(request, symbol)
    )
      continue
    const check = checkSymbolQuoteEvidence(
      request,
      symbol,
      latest[symbol],
      latestTrades[symbol],
      candidateSet?.has(symbol) === true,
      rangeEndNanos,
      maxQuoteAgeNanos,
      minimumDelay,
      maximumDelay,
    )
    if (Result.isFailure(check)) return Result.fail(check.failure)
  }
  return Result.succeed(Object.freeze(latest))
}

interface LineageGroup {
  readonly topic: string
  readonly partition: number
  readonly seenOffsets: Set<string>
  firstNum: number
  lastNum: number
  firstBig?: bigint
  lastBig?: bigint
  count: number
}

export const lineageOf = (
  records: readonly (IntradayBar | IntradayQuote | IntradayTrade)[],
): Result.Result<readonly IntradayLineage[], IntradaySnapshotFailure> => {
  const groupsByTopic = new Map<string, Map<number, LineageGroup>>()
  const allGroups: LineageGroup[] = []
  let lastTopic = ''
  let lastPartition = -1
  let lastGroup: LineageGroup | undefined
  const length = records.length
  for (let index = 0; index < length; index++) {
    const record = records[index]!
    const topic = record.sourceTopic
    const partition = record.sourcePartition
    let group: LineageGroup | undefined
    if (topic === lastTopic && partition === lastPartition) {
      group = lastGroup
    } else {
      let byPartition = groupsByTopic.get(topic)
      if (byPartition === undefined) {
        byPartition = new Map()
        groupsByTopic.set(topic, byPartition)
      }
      group = byPartition.get(partition)
      if (group === undefined) {
        const offsetStr = record.sourceOffset
        const fastOffset = isCanonicalUnsignedInt(offsetStr) && offsetStr.length <= 15
        group = {
          topic,
          partition,
          seenOffsets: new Set([offsetStr]),
          firstNum: fastOffset ? Number(offsetStr) : 0,
          lastNum: fastOffset ? Number(offsetStr) : 0,
          ...(fastOffset ? {} : { firstBig: BigInt(offsetStr), lastBig: BigInt(offsetStr) }),
          count: 1,
        }
        byPartition.set(partition, group)
        allGroups.push(group)
        lastTopic = topic
        lastPartition = partition
        lastGroup = group
        continue
      }
      lastTopic = topic
      lastPartition = partition
      lastGroup = group
    }
    const offsetStr = record.sourceOffset
    if (group!.seenOffsets.has(offsetStr)) {
      const identity = `${topic}\u0000${partition}\u0000${offsetStr}`
      return Result.fail(failure('lineage', 'intraday snapshot repeats a Kafka record identity', { identity }))
    }
    group!.seenOffsets.add(offsetStr)
    if (group!.firstBig === undefined && isCanonicalUnsignedInt(offsetStr) && offsetStr.length <= 15) {
      const offsetNum = Number(offsetStr)
      if (offsetNum < group!.firstNum) group!.firstNum = offsetNum
      if (offsetNum > group!.lastNum) group!.lastNum = offsetNum
    } else {
      const offsetBig = BigInt(offsetStr)
      if (group!.firstBig === undefined) {
        group!.firstBig = BigInt(group!.firstNum)
        group!.lastBig = BigInt(group!.lastNum)
      }
      if (offsetBig < group!.firstBig) group!.firstBig = offsetBig
      if (offsetBig > group!.lastBig!) group!.lastBig = offsetBig
    }
    group!.count++
  }
  allGroups.sort((left, right) => compareCanonicalText(left.topic, right.topic) || left.partition - right.partition)
  const lineage: IntradayLineage[] = []
  for (let index = 0; index < allGroups.length; index++) {
    const group = allGroups[index]!
    lineage.push(
      Object.freeze({
        sourceTopic: group.topic,
        sourcePartition: group.partition,
        firstOffset: group.firstBig !== undefined ? String(group.firstBig) : String(group.firstNum),
        lastOffset: group.lastBig !== undefined ? String(group.lastBig) : String(group.lastNum),
        recordCount: group.count,
      }),
    )
  }
  return Result.succeed(Object.freeze(lineage))
}

const hash = (value: unknown, label: string): Result.Result<string, IntradaySnapshotFailure> =>
  Result.mapError(canonicalHashV1Result(value), (cause) =>
    failure('hash', `intraday ${label} is not canonically hashable`, undefined, cause),
  )

export interface IntradaySnapshotRows {
  readonly archiveWatermarks: readonly unknown[]
  readonly bars: readonly unknown[]
  readonly quotes: readonly unknown[]
  readonly trades: readonly unknown[]
}

export type PersistedIntradaySnapshotRows = Omit<IntradaySnapshotRows, 'archiveWatermarks'>

export const candidateAvailability = (
  request: IntradaySnapshotQuery,
  bars: readonly IntradayBar[],
  quotes: readonly IntradayQuote[],
  trades: readonly IntradayTrade[],
  clockSkewMs = 0,
): Result.Result<
  {
    readonly latest: Readonly<Record<string, IntradayQuote>>
    readonly exclusions: readonly IntradayCandidateExclusion[]
  },
  IntradaySnapshotFailure
> => {
  const candidates = new Set(request.candidateSymbols)
  const benchmarks = request.benchmarkSymbols === undefined ? undefined : new Set(request.benchmarkSymbols)
  const rangeEndNanos = intradayInstantNanos(request.rangeEndAt)
  const completionEventAt = rangeEndNanos - 60_000_000_000n
  const rangeEndMs = parseCanonicalUtcMillis(request.rangeEndAt)
  const completionMs = Number.isFinite(rangeEndMs) ? rangeEndMs - minuteMs : Number.NaN
  const tailBarsBySymbol = new Map<string, IntradayBar[]>()
  let lastEventAt = ''
  let lastEventRel = Number.NaN
  for (let index = 0; index < bars.length; index++) {
    const bar = bars[index]!
    const eventAtStr = bar.eventAt
    if (Number.isFinite(completionMs)) {
      let eventRel: number
      if (eventAtStr === lastEventAt) {
        eventRel = lastEventRel
      } else {
        eventRel = intradayInstantRelativeNanos(eventAtStr, completionMs)
        lastEventAt = eventAtStr
        lastEventRel = eventRel
      }
      if (Number.isFinite(eventRel)) {
        if (eventRel < 0) continue
      } else if (intradayInstantNanos(eventAtStr) < completionEventAt) {
        continue
      }
    } else if (intradayInstantNanos(eventAtStr) < completionEventAt) {
      continue
    }
    let list = tailBarsBySymbol.get(bar.symbol)
    if (list === undefined) {
      list = []
      tailBarsBySymbol.set(bar.symbol, list)
    }
    list.push(bar)
  }
  const latest: Record<string, IntradayQuote> = {}
  const latestTrades: Record<string, IntradayTrade> = {}
  for (let index = 0; index < quotes.length; index++) {
    const quote = quotes[index]!
    latest[quote.symbol] = quote
  }
  for (let index = 0; index < trades.length; index++) {
    const trade = trades[index]!
    latestTrades[trade.symbol] = trade
  }
  const expectedDelayMs = request.delayClass === 'delayed_15m_consolidated' ? 15 * minuteMs : 0
  const minimumDelay = millisecondsAsNanos(expectedDelayMs) - BigInt(clockSkewMs) * 1_000_000n
  const maximumDelay = millisecondsAsNanos(expectedDelayMs + request.maximumQuoteAgeMs + clockSkewMs)
  const maxQuoteAgeNanos = millisecondsAsNanos(request.maximumQuoteAgeMs)
  const exclusions: IntradayCandidateExclusion[] = []
  const symbols = intradaySnapshotSymbols(request)
  for (let index = 0; index < symbols.length; index++) {
    const symbol = symbols[index]!
    if (usesOptionalSpyBars(request, symbol)) continue
    const coverage = checkSymbolBarCoverage(
      request,
      symbol,
      tailBarsBySymbol.get(symbol) ?? [],
      completionEventAt,
      clockSkewMs,
    )
    if (benchmarks?.has(symbol) === true && Result.isFailure(coverage)) return Result.fail(coverage.failure)
    let failureCause: IntradaySnapshotFailure | undefined
    if (Result.isFailure(coverage)) {
      failureCause = coverage.failure
    } else if (
      request.purpose !== IntradaySnapshotPurpose.BreadthRegime &&
      !usesCompletedBarBenchmark(request, symbol)
    ) {
      const check = checkSymbolQuoteEvidence(
        request,
        symbol,
        latest[symbol],
        latestTrades[symbol],
        candidates.has(symbol),
        rangeEndNanos,
        maxQuoteAgeNanos,
        minimumDelay,
        maximumDelay,
      )
      if (Result.isFailure(check)) failureCause = check.failure
    }
    if (failureCause === undefined) {
      if (!candidates.has(symbol)) continue
      const quote = latest[symbol]
      const trade = usesWindowTradeEvidence(request, symbol) ? undefined : latestTrades[symbol]
      let stale: IntradayQuote | IntradayTrade | undefined
      if (quote !== undefined && intradayAgeNanos(request.observedAt, quote.eventAt) > maxQuoteAgeNanos) {
        stale = quote
      } else if (trade !== undefined && intradayAgeNanos(request.observedAt, trade.eventAt) > maxQuoteAgeNanos) {
        stale = trade
      }
      if (stale !== undefined) {
        const message = usesWindowTradeEvidence(request, symbol)
          ? 'intraday quote exceeds the decision-time freshness bound'
          : 'intraday quote or trade exceeds the decision-time freshness bound'
        exclusions.push(Object.freeze({ symbol, reason: 'freshness', message }))
      }
      continue
    }
    if (
      candidates.has(symbol) &&
      (failureCause.reason === 'not-ready' ||
        (failureCause.reason === 'freshness' &&
          failureCause.ingestionDelayDirection === IntradayIngestionDelayDirection.AboveMaximum))
    ) {
      exclusions.push(Object.freeze({ symbol, reason: failureCause.reason, message: failureCause.message }))
    } else {
      return Result.fail(failureCause)
    }
  }
  return Result.succeed({ latest: Object.freeze(latest), exclusions: Object.freeze(exclusions) })
}

export const verifyIntradaySnapshot = (
  request: IntradaySnapshotRequest,
  rows: IntradaySnapshotRows,
): Result.Result<IntradayMarketSnapshot, IntradaySnapshotFailure> =>
  Result.gen(function* () {
    const verifiedRequest = yield* verifyIntradaySnapshotRequest(request)
    const actualWatermarks = yield* verifyIntradayArchiveWatermarks(verifiedRequest, rows.archiveWatermarks)
    yield* validateArchiveProgress(verifiedRequest.archiveWatermarks, actualWatermarks)
    const decoded = yield* Result.all({
      bars: decodeIntradayBarRows(rows.bars),
      quotes: decodeIntradayQuoteRows(rows.quotes),
      trades: decodeIntradayTradeRows(rows.trades),
    })
    const marketCloseAt = snapshotMarketCloseAt(
      verifiedRequest.calendar,
      verifiedRequest.sessionDate,
      verifiedRequest.observedAt,
    )
    if (marketCloseAt === undefined) {
      return yield* Result.fail(failure('request', 'intraday snapshot has no bound exchange session'))
    }
    const bars = Object.freeze((yield* Result.all(decoded.bars.map(normalizeBar))).toSorted(compareRecords))
    const quotes = Object.freeze((yield* Result.all(decoded.quotes.map(normalizeQuote))).toSorted(compareRecords))
    const trades = Object.freeze((yield* Result.all(decoded.trades.map(normalizeTrade))).toSorted(compareRecords))
    const allRecords = [...bars, ...quotes, ...trades].toSorted(compareRecords)
    yield* validateSourceTopics(verifiedRequest, bars, quotes, trades)
    yield* validateIdentity(verifiedRequest, bars, verifiedRequest.rangeEndAt, false, verifiedRequest.archiveWatermarks)
    yield* validateIdentity(
      verifiedRequest,
      [...quotes, ...trades],
      marketCloseAt,
      true,
      verifiedRequest.archiveWatermarks,
    )
    yield* validateBarStructure(verifiedRequest, bars)
    const lineage = yield* lineageOf(allRecords)
    const minimumFeedDelay = millisecondsAsNanos(
      verifiedRequest.delayClass === 'delayed_15m_consolidated' ? 15 * minuteMs : 0,
    )
    for (const evidence of [...quotes, ...trades]) {
      if (intradayAgeNanos(evidence.ingestedAt, evidence.eventAt) < minimumFeedDelay) {
        return yield* Result.fail(
          new IntradaySnapshotFailure({
            reason: 'freshness',
            message: 'intraday evidence does not match its declared feed delay',
            ingestionDelayDirection: IntradayIngestionDelayDirection.BelowMinimum,
            facts: {
              symbol: evidence.symbol,
              sourceTopic: evidence.sourceTopic,
              delayClass: verifiedRequest.delayClass,
              eventAt: evidence.eventAt,
              ingestedAt: evidence.ingestedAt,
            },
          }),
        )
      }
    }
    const availability =
      verifiedRequest.candidateSymbols === undefined
        ? yield* Result.flatMap(validateBarCoverage(verifiedRequest, bars), () =>
            Result.map(latestQuotes(verifiedRequest, quotes, trades), (latest) => ({ latest, exclusions: [] })),
          )
        : yield* candidateAvailability(verifiedRequest, bars, quotes, trades)
    const barsContentHash = yield* hash(bars, 'bars')
    const quotesContentHash = yield* hash(quotes, 'quotes')
    const tradesContentHash = yield* hash(trades, 'trades')
    const archiveWatermarks = Object.freeze(
      verifiedRequest.archiveWatermarks.map((watermark) => Object.freeze({ ...watermark })),
    )
    const material = {
      schemaVersion: 'bayn.intraday-market-snapshot.v1',
      sessionDate: verifiedRequest.sessionDate,
      calendar: verifiedRequest.calendar,
      rangeStartAt: verifiedRequest.rangeStartAt,
      rangeEndAt: verifiedRequest.rangeEndAt,
      observedAt: verifiedRequest.observedAt,
      universeId: verifiedRequest.universeId,
      universeSymbolHash: verifiedRequest.universeSymbolHash,
      ...(verifiedRequest.symbols === undefined ? {} : { universe: Object.freeze([...verifiedRequest.universe]) }),
      symbols: Object.freeze([...intradaySnapshotSymbols(verifiedRequest)]),
      ...(verifiedRequest.purpose === undefined ? {} : { purpose: verifiedRequest.purpose }),
      ...(verifiedRequest.candidateSymbols === undefined
        ? {}
        : {
            candidateSymbols: verifiedRequest.candidateSymbols,
            candidateExclusions: availability.exclusions,
          }),
      feed: verifiedRequest.feed,
      delayClass: verifiedRequest.delayClass,
      sourceTopics: Object.freeze({ ...verifiedRequest.sourceTopics }),
      archiveWatermarks,
      maximumQuoteAgeMs: verifiedRequest.maximumQuoteAgeMs,
      minimumWatermarkLagMs: verifiedRequest.minimumWatermarkLagMs,
      ...(verifiedRequest.candidateEvidencePolicy === undefined
        ? {}
        : { candidateEvidencePolicy: verifiedRequest.candidateEvidencePolicy }),
      ...(verifiedRequest.benchmarkEvidencePolicy === undefined
        ? {}
        : { benchmarkEvidencePolicy: verifiedRequest.benchmarkEvidencePolicy }),
      ...(verifiedRequest.benchmarkSymbols === undefined ? {} : { benchmarkSymbols: verifiedRequest.benchmarkSymbols }),
      barCount: bars.length,
      quoteCount: quotes.length,
      tradeCount: trades.length,
      barsContentHash,
      quotesContentHash,
      tradesContentHash,
      lineage,
    } as const
    const contentHash = yield* hash(material, 'snapshot content')
    const snapshotId = yield* hash({ ...material, contentHash }, 'snapshot identity')
    const manifest: IntradaySnapshotManifest = Object.freeze({ ...material, contentHash, snapshotId })
    return Object.freeze({ bars, quotes, trades, latestQuotes: availability.latest, manifest })
  })

const archiveIdentityRow = (record: IntradayRecordIdentity) => ({
  provider: record.provider,
  universe_id: record.universeId,
  universe_symbol_hash: record.universeSymbolHash,
  feed: record.feed,
  market_session: record.marketSession,
  delay_class: record.delayClass,
  symbol: record.symbol,
  event_at: record.eventAt,
  ingested_at: record.ingestedAt,
  source_topic: record.sourceTopic,
  source_partition: record.sourcePartition,
  source_offset: record.sourceOffset,
  schema_version: record.schemaVersion,
  ...(record.nativePayload === undefined ? {} : { native_payload: record.nativePayload }),
})

const validateReplayEventTimestamp = (
  record: IntradayQuote | IntradayTrade,
): Result.Result<void, IntradaySnapshotFailure> =>
  Result.try({
    try: () => void intradayInstantNanos(record.eventAt),
    catch: (cause) =>
      failure('rows', 'intraday quote or trade timestamp does not match the archive contract', undefined, cause),
  })

const validateReplayPayload = <T extends IntradayQuote | IntradayTrade>(
  record: T,
  payload: (record: T) => readonly number[],
): Result.Result<void, IntradaySnapshotFailure> =>
  Result.try({
    try: () => void JSON.stringify(payload(record)),
    catch: (cause) =>
      failure('rows', 'intraday quote or trade payload does not match the archive contract', undefined, cause),
  })

const validateReplayCandidates = <T extends IntradayQuote | IntradayTrade>(
  records: readonly T[],
  recordKind: 'quote' | 'trade',
  payload: (record: T) => readonly number[],
): Result.Result<void, IntradaySnapshotFailure> =>
  Result.gen(function* () {
    const observedSymbols = new Set<string>()
    for (const record of records) {
      yield* validateReplayEventTimestamp(record)
      yield* validateReplayPayload(record, payload)
      if (observedSymbols.has(record.symbol)) {
        return yield* Result.fail(
          failure('rows', `intraday replay snapshot contains more than one ${recordKind} candidate for a symbol`, {
            symbol: record.symbol,
          }),
        )
      }
      observedSymbols.add(record.symbol)
    }
    return undefined
  })

const replaySnapshotEnvelope = (snapshot: unknown): Result.Result<IntradayMarketSnapshot, IntradaySnapshotFailure> =>
  decodeReplaySnapshotEnvelope(snapshot).pipe(
    Result.map(() => snapshot as IntradayMarketSnapshot),
    Result.mapError((cause) =>
      failure('rows', 'intraday replay snapshot and manifest do not match the archive contract', undefined, cause),
    ),
  )

export const replayedBarRow = (bar: IntradayBar): Result.Result<IntradayBarRow, IntradaySnapshotFailure> => {
  let candidate: IntradayBarRow
  try {
    candidate = {
      ...archiveIdentityRow(bar),
      channel: bar.channel,
      is_final: bar.final ? 1 : 0,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
      vwap: bar.vwap,
      trade_count: bar.tradeCount,
    }
  } catch (cause) {
    return Result.fail(failure('rows', 'intraday replayed bar does not match the archive contract', undefined, cause))
  }
  return decodeGeneratedIntradayBarRow(candidate).pipe(
    Result.mapError((cause) =>
      failure('rows', 'intraday replayed bar does not match the archive contract', undefined, cause),
    ),
  )
}

export const persistIntradayRecordRows = (
  snapshot: Pick<IntradayMarketSnapshot, 'bars' | 'quotes' | 'trades'>,
): Result.Result<PersistedIntradaySnapshotRows, IntradaySnapshotFailure> =>
  Result.gen(function* () {
    const collections = snapshot
    const barCount = collections.bars.length
    const bars: IntradayBarRow[] = []
    for (let index = 0; index < barCount; index++) {
      const decoded = replayedBarRow(collections.bars[index]!)
      if (Result.isFailure(decoded)) return yield* Result.fail(decoded.failure)
      bars.push(decoded.success)
    }
    yield* validateReplayCandidates(collections.quotes, 'quote', (quote) => [
      quote.bidPrice,
      quote.bidSize,
      quote.askPrice,
      quote.askSize,
    ])
    yield* validateReplayCandidates(collections.trades, 'trade', (trade) => [trade.price, trade.size])
    return {
      bars,
      quotes: collections.quotes.map((quote) => ({
        ...archiveIdentityRow(quote),
        bid_price: quote.bidPrice,
        bid_size: quote.bidSize,
        ask_price: quote.askPrice,
        ask_size: quote.askSize,
      })),
      trades: collections.trades.map((trade) => ({
        ...archiveIdentityRow(trade),
        price: trade.price,
        size: trade.size,
      })),
    }
  })

export const persistIntradaySnapshotRows = (
  snapshot: IntradayMarketSnapshot,
): Result.Result<PersistedIntradaySnapshotRows, IntradaySnapshotFailure> =>
  replaySnapshotEnvelope(snapshot).pipe(Result.flatMap(persistIntradayRecordRows))

/**
 * Re-enters an already materialized snapshot through the authoritative row
 * verifier. This is intentionally stronger than rehashing caller-provided
 * payloads: every archive, identity, ordering, coverage, freshness, and
 * lineage invariant is evaluated again before replay or execution.
 */
export const reverifyIntradayMarketSnapshot = (
  snapshot: IntradayMarketSnapshot,
): Result.Result<IntradayMarketSnapshot, IntradaySnapshotFailure> =>
  Result.gen(function* () {
    const replay = yield* replaySnapshotEnvelope(snapshot)
    const { manifest } = replay
    const rows = yield* persistIntradaySnapshotRows(replay)
    const request: IntradaySnapshotRequest = {
      sessionDate: manifest.sessionDate,
      calendar: manifest.calendar,
      rangeStartAt: manifest.rangeStartAt,
      rangeEndAt: manifest.rangeEndAt,
      observedAt: manifest.observedAt,
      universeId: manifest.universeId,
      universeSymbolHash: manifest.universeSymbolHash,
      universe: manifest.universe ?? manifest.symbols,
      ...(manifest.universe === undefined ? {} : { symbols: manifest.symbols }),
      ...(manifest.purpose === undefined ? {} : { purpose: manifest.purpose }),
      ...(manifest.candidateSymbols === undefined ? {} : { candidateSymbols: manifest.candidateSymbols }),
      feed: manifest.feed,
      delayClass: manifest.delayClass,
      sourceTopics: manifest.sourceTopics,
      maximumQuoteAgeMs: manifest.maximumQuoteAgeMs,
      minimumWatermarkLagMs: manifest.minimumWatermarkLagMs,
      ...(manifest.candidateEvidencePolicy === undefined
        ? {}
        : { candidateEvidencePolicy: manifest.candidateEvidencePolicy }),
      ...(manifest.benchmarkEvidencePolicy === undefined
        ? {}
        : { benchmarkEvidencePolicy: manifest.benchmarkEvidencePolicy }),
      ...(manifest.benchmarkSymbols === undefined ? {} : { benchmarkSymbols: manifest.benchmarkSymbols }),
      archiveWatermarks: manifest.archiveWatermarks,
    }
    const verified = yield* verifyIntradaySnapshot(request, {
      archiveWatermarks: manifest.archiveWatermarks.map((watermark) => ({
        source_topic: watermark.sourceTopic,
        source_partition: watermark.sourcePartition,
        inclusive_last_offset: watermark.inclusiveLastOffset,
      })),
      ...rows,
    })
    const boundHashes = yield* Result.all({
      expectedManifest: hash(verified.manifest, 'reverified manifest'),
      actualManifest: hash(manifest, 'bound manifest'),
      expectedLatestQuotes: hash(verified.latestQuotes, 'reverified latest quotes'),
      actualLatestQuotes: hash(replay.latestQuotes, 'bound latest quotes'),
    })
    if (
      boundHashes.expectedManifest !== boundHashes.actualManifest ||
      boundHashes.expectedLatestQuotes !== boundHashes.actualLatestQuotes
    ) {
      return yield* Result.fail(failure('hash', 'intraday snapshot does not match authoritative row verification'))
    }
    return verified
  })
