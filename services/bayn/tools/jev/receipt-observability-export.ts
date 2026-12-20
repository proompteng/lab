import { parseArgs } from 'node:util'

import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Data, Effect, FileSystem, Layer, Logger, Result, Schema, Stdio, Stream } from 'effect'

import { researchReaderConfig } from '@/src/db/research-reader-config'
import { PostgresClientLive } from '@/src/db/postgres-client'
import { CompositeGateEvidence } from '@/src/jev/composite-scoring'
import { compareIntradayInstants } from '@/src/market-data/intraday/time'
import { IsoDateSchema, StrictNonEmptyStringSchema, strictParseOptions } from '@/src/schemas'

export const jevReceiptObservabilitySchemaVersion = 'bayn.jev-receipt-observability.v1' as const
export const jevReceiptObservabilityExportSchemaVersion = 'bayn.jev-receipt-observability-export.v1' as const

export const legacyReceiptTsvColumns = [
  'request_id',
  'cycle_id',
  'symbol',
  'observed_at',
  'bid_micros',
  'ask_micros',
  'capital_micros',
  'disposition_status',
  'jev_status',
  'jev_model',
  'jev_started_at',
  'jev_completed_at',
  'jev_answers_json',
  'proposals_json',
] as const

export const observabilityTsvColumns = [
  ...legacyReceiptTsvColumns,
  'protocol_version',
  'spread_bps',
  'displayed_bid_quantity_atoms',
  'displayed_bid_shares',
  'displayed_ask_shares',
  'quote_age_ms',
  'quote_feed',
  'trade_anchored_price_micros',
  'composite_evidence_version',
  'proposal_gate_evidence_json',
  'all_stops_beyond_structure',
  'any_stop_touched_since_structure',
  'any_target_obstructed',
  'macro_long_regime',
  'macro_long_multiplier_bps',
  'macro_short_regime',
  'macro_short_multiplier_bps',
  'premarket_feed',
  'premarket_bar_count',
  'premarket_range_bps',
  'premarket_volume',
  'premarket_gap_bps',
] as const

export class ReceiptObservabilityError extends Data.TaggedError('ReceiptObservabilityError')<{
  readonly message: string
}> {}

export interface ObservationQuoteInput {
  readonly symbol: string
  readonly feed?: string | null
  readonly event_at: string
  readonly bid_price?: number | string | null
  readonly ask_price?: number | string | null
  readonly bid_size?: number | string | null
  readonly ask_size?: number | string | null
}

export interface PreMarketBarInput {
  readonly symbol: string
  readonly feed?: string | null
  readonly market_session?: string | null
  readonly is_final?: number | boolean | null
  readonly event_at: string
  readonly open?: number | string | null
  readonly high?: number | string | null
  readonly low?: number | string | null
  readonly close?: number | string | null
  readonly volume?: number | string | null
}

export interface ProposalGateEvidenceRow {
  readonly proposalId: string
  readonly setup: string | null
  readonly positionSide: 'LONG' | 'SHORT' | null
  readonly stopBeyondStructure: boolean
  readonly stopTouchedSinceStructure: boolean
  readonly deterministicTargetObstruction: 'PRESENT' | 'ABSENT' | 'UNKNOWN'
}

export interface PreMarketContextSummary {
  readonly feed: string | null
  readonly barCount: number
  readonly openMicros: string | null
  readonly highMicros: string | null
  readonly lowMicros: string | null
  readonly lastCloseMicros: string | null
  readonly rangeBps: number | null
  readonly volume: number | null
  readonly gapFromPriorCloseBps: number | null
}

export interface JevReceiptObservabilityRow {
  readonly schemaVersion: typeof jevReceiptObservabilitySchemaVersion
  readonly requestId: string
  readonly cycleId: string
  readonly symbol: string
  readonly observedAt: string
  readonly bidMicros: string | null
  readonly askMicros: string | null
  readonly capitalMicros: string | null
  readonly dispositionStatus: string | null
  readonly jevStatus: string | null
  readonly jevModel: string | null
  readonly jevStartedAt: string | null
  readonly jevCompletedAt: string | null
  readonly jevAnswers: Record<string, unknown>
  readonly proposals: readonly Record<string, unknown>[]
  readonly protocolSchemaVersion: string | null
  readonly spreadBps: number | null
  readonly displayedBidQuantityAtoms: string | null
  readonly displayedBidShares: number | null
  readonly displayedAskShares: number | null
  readonly quoteAgeMs: number | null
  readonly quoteFeed: string | null
  readonly tradeAnchoredPriceMicros: string | null
  readonly compositeEvidenceVersion: 'bayn.jev-proposal-evidence.v3' | null
  readonly proposalGateEvidence: readonly ProposalGateEvidenceRow[]
  readonly allProposalsStopBeyondStructure: boolean | null
  readonly anyProposalStopTouchedSinceStructure: boolean | null
  readonly anyProposalDeterministicTargetObstructed: boolean | null
  readonly macroLongRegime: string | null
  readonly macroLongMultiplierBps: number | null
  readonly macroShortRegime: string | null
  readonly macroShortMultiplierBps: number | null
  readonly preMarket: PreMarketContextSummary
}

export interface ExtractJevReceiptObservabilityInput {
  readonly requestPayload: Record<string, unknown>
  readonly receiptPayload: Record<string, unknown> | null
  readonly observationQuotes?: readonly ObservationQuoteInput[] | undefined
  readonly preMarketBars?: readonly PreMarketBarInput[] | undefined
  readonly priorRegularCloseMicros?: string | null | undefined
  readonly regularOpenAt?: string | null | undefined
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asString = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null)

const asFiniteNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

const asBigIntString = (value: unknown): string | null => {
  if (typeof value === 'string' && /^-?(?:0|[1-9][0-9]*)$/.test(value)) return value
  return null
}

const round6 = (value: number) => Math.round(value * 1_000_000) / 1_000_000

const computeSpreadBps = (bidMicros: string | null, askMicros: string | null): number | null => {
  if (bidMicros === null || askMicros === null) return null
  const bid = BigInt(bidMicros)
  const ask = BigInt(askMicros)
  if (bid <= 0n || ask <= 0n || bid > ask) return null
  const mid = (Number(bid) + Number(ask)) / 2
  if (!Number.isFinite(mid) || mid <= 0) return null
  return round6(((Number(ask) - Number(bid)) / mid) * 10_000)
}

const priceToMicros = (value: number | string | null | undefined): bigint | null => {
  const num = asFiniteNumber(value)
  if (num === null || num <= 0) return null
  const scaled = Math.round(num * 1_000_000)
  return Number.isSafeInteger(scaled) && scaled > 0 ? BigInt(scaled) : null
}

const sharesToAtoms = (value: number | string | null | undefined): string | null => {
  const num = asFiniteNumber(value)
  if (num === null || num < 0) return null
  const scaled = Math.round(num * 1_000_000_000)
  return Number.isSafeInteger(scaled) && scaled >= 0 ? BigInt(scaled).toString() : null
}

const decodeCompositeEvidence = Schema.decodeUnknownResult(CompositeGateEvidence)

const selectCausalQuote = (
  quotes: readonly ObservationQuoteInput[] | undefined,
  symbol: string,
  observedAt: string,
): ObservationQuoteInput | null => {
  if (quotes === undefined || quotes.length === 0 || observedAt === '') return null
  let best: ObservationQuoteInput | null = null
  for (const quote of quotes) {
    if (quote.symbol !== symbol) continue
    if (compareIntradayInstants(quote.event_at, observedAt) > 0) continue
    if (best === null || compareIntradayInstants(quote.event_at, best.event_at) >= 0) best = quote
  }
  return best
}

const summarizePreMarketBars = (
  bars: readonly PreMarketBarInput[] | undefined,
  symbol: string,
  observedAt: string,
  regularOpenAt: string | null | undefined,
  priorRegularCloseMicros: string | null | undefined,
): PreMarketContextSummary => {
  const empty: PreMarketContextSummary = {
    feed: null,
    barCount: 0,
    openMicros: null,
    highMicros: null,
    lowMicros: null,
    lastCloseMicros: null,
    rangeBps: null,
    volume: null,
    gapFromPriorCloseBps: null,
  }
  if (bars === undefined || bars.length === 0 || observedAt === '') return empty
  const eligible = bars
    .filter((bar) => {
      if (bar.symbol !== symbol) return false
      if (bar.market_session !== 'pre') return false
      if (bar.is_final === 0 || bar.is_final === false) return false
      if (compareIntradayInstants(bar.event_at, observedAt) > 0) return false
      if (
        regularOpenAt !== null &&
        regularOpenAt !== undefined &&
        compareIntradayInstants(bar.event_at, regularOpenAt) >= 0
      )
        return false
      return true
    })
    .toSorted((a, b) => compareIntradayInstants(a.event_at, b.event_at))
  if (eligible.length === 0) return empty

  let openMicros: bigint | null = null
  let highMicros: bigint | null = null
  let lowMicros: bigint | null = null
  let lastCloseMicros: bigint | null = null
  let volume = 0
  let hasVolume = false
  let feed: string | null = null
  for (const bar of eligible) {
    const o = priceToMicros(bar.open)
    const h = priceToMicros(bar.high)
    const l = priceToMicros(bar.low)
    const c = priceToMicros(bar.close)
    if (openMicros === null && o !== null) openMicros = o
    if (h !== null && (highMicros === null || h > highMicros)) highMicros = h
    if (l !== null && (lowMicros === null || l < lowMicros)) lowMicros = l
    if (c !== null) lastCloseMicros = c
    const v = asFiniteNumber(bar.volume)
    if (v !== null && v >= 0) {
      volume += v
      hasVolume = true
    }
    if (feed === null && typeof bar.feed === 'string' && bar.feed.length > 0) feed = bar.feed
  }

  const rangeBps =
    highMicros !== null && lowMicros !== null && lastCloseMicros !== null && lastCloseMicros > 0n
      ? round6(((Number(highMicros) - Number(lowMicros)) / Number(lastCloseMicros)) * 10_000)
      : null
  const priorClose = asBigIntString(priorRegularCloseMicros)
  const gapFromPriorCloseBps =
    priorClose !== null && BigInt(priorClose) > 0n && lastCloseMicros !== null
      ? round6(((Number(lastCloseMicros) - Number(BigInt(priorClose))) / Number(BigInt(priorClose))) * 10_000)
      : null

  return {
    feed,
    barCount: eligible.length,
    openMicros: openMicros?.toString() ?? null,
    highMicros: highMicros?.toString() ?? null,
    lowMicros: lowMicros?.toString() ?? null,
    lastCloseMicros: lastCloseMicros?.toString() ?? null,
    rangeBps,
    volume: hasVolume ? volume : null,
    gapFromPriorCloseBps,
  }
}

export const extractJevReceiptObservabilityRow = (
  input: ExtractJevReceiptObservabilityInput,
): JevReceiptObservabilityRow => {
  const req = input.requestPayload
  const rec = input.receiptPayload
  const requestId = asString(req['requestId']) ?? ''
  const cycleId = asString(req['cycleId']) ?? ''
  const symbol = asString(req['symbol']) ?? ''
  const observedAt = asString(req['observedAt']) ?? ''

  const innerReq = isRecord(req['request']) ? req['request'] : null
  const funding = innerReq !== null && isRecord(innerReq['funding']) ? innerReq['funding'] : null
  const protocol = innerReq !== null && isRecord(innerReq['protocol']) ? innerReq['protocol'] : null
  const numericalState = innerReq !== null && isRecord(innerReq['numericalState']) ? innerReq['numericalState'] : null
  const sessionState = numericalState !== null && isRecord(numericalState['session']) ? numericalState['session'] : null
  const candidateState =
    numericalState !== null && isRecord(numericalState['candidate']) ? numericalState['candidate'] : null
  const quoteState = candidateState !== null && isRecord(candidateState['quote']) ? candidateState['quote'] : null
  const macroState = numericalState !== null && isRecord(numericalState['macro']) ? numericalState['macro'] : null
  const macroLong = macroState !== null && isRecord(macroState['long']) ? macroState['long'] : null
  const macroShort = macroState !== null && isRecord(macroState['short']) ? macroState['short'] : null
  const tradeAnchored =
    funding !== null && isRecord(funding['tradeAnchoredContext']) ? funding['tradeAnchoredContext'] : null
  const freshTrade =
    tradeAnchored !== null && isRecord(tradeAnchored['freshTrade']) ? tradeAnchored['freshTrade'] : null

  const bidMicros = funding !== null ? asBigIntString(funding['bidMicros']) : null
  const askMicros = funding !== null ? asBigIntString(funding['askMicros']) : null
  const capitalMicros = funding !== null ? asBigIntString(funding['capitalMicros']) : null
  const protocolSchemaVersion = protocol !== null ? asString(protocol['schemaVersion']) : null

  const outcome = rec !== null && isRecord(rec['outcome']) ? rec['outcome'] : null
  const completion = outcome !== null && isRecord(outcome['completion']) ? outcome['completion'] : null
  const handoff = completion !== null && isRecord(completion['handoff']) ? completion['handoff'] : null
  const disposition = handoff !== null && isRecord(handoff['disposition']) ? handoff['disposition'] : null
  const evaluation = disposition !== null && isRecord(disposition['evaluation']) ? disposition['evaluation'] : null
  const jev = completion !== null && isRecord(completion['jev']) ? completion['jev'] : null
  const inference = jev !== null && isRecord(jev['inference']) ? jev['inference'] : null
  const response = inference !== null && isRecord(inference['response']) ? inference['response'] : null
  const jevRequest = disposition !== null && isRecord(disposition['jevRequest']) ? disposition['jevRequest'] : null

  const dispositionStatus = disposition !== null ? asString(disposition['status']) : null
  const jevStatus = jev !== null ? asString(jev['status']) : null
  const jevModel = response !== null ? asString(response['model']) : null
  const jevStartedAt =
    (inference !== null ? asString(inference['startedAt']) : null) ?? (rec !== null ? asString(rec['startedAt']) : null)
  const jevCompletedAt =
    (inference !== null ? asString(inference['completedAt']) : null) ??
    (completion !== null ? asString(completion['completedAt']) : null) ??
    (rec !== null ? asString(rec['completedAt']) : null)
  const jevAnswers = response !== null && isRecord(response['answers']) ? response['answers'] : {}
  const proposals: readonly Record<string, unknown>[] =
    evaluation !== null && Array.isArray(evaluation['proposals'])
      ? evaluation['proposals'].filter((item): item is Record<string, unknown> => isRecord(item))
      : []

  const causalQuote = selectCausalQuote(input.observationQuotes, symbol, observedAt)
  const fundingBidAtoms = funding !== null ? asBigIntString(funding['displayedBidQuantityAtoms']) : null
  const obsBidAtoms = causalQuote !== null ? sharesToAtoms(causalQuote.bid_size) : null
  const displayedBidQuantityAtoms = fundingBidAtoms ?? obsBidAtoms
  const displayedBidShares =
    displayedBidQuantityAtoms !== null ? round6(Number(BigInt(displayedBidQuantityAtoms)) / 1_000_000_000) : null
  const obsAskSize = causalQuote !== null ? asFiniteNumber(causalQuote.ask_size) : null
  const displayedAskShares = obsAskSize !== null && obsAskSize >= 0 ? obsAskSize : null
  const quoteAgeMs = quoteState !== null ? asFiniteNumber(quoteState['ageMs']) : null
  const quoteFeed =
    (tradeAnchored !== null ? asString(tradeAnchored['feed']) : null) ??
    (sessionState !== null ? asString(sessionState['feed']) : null) ??
    (causalQuote !== null ? asString(causalQuote.feed) : null)
  const tradeAnchoredPriceMicros = freshTrade !== null ? asBigIntString(freshTrade['priceMicros']) : null

  const compositeDecoded =
    jevRequest !== null && isRecord(jevRequest['state']) ? decodeCompositeEvidence(jevRequest['state']) : null
  const compositeEvidence =
    compositeDecoded !== null && Result.isSuccess(compositeDecoded) ? compositeDecoded.success : null

  const proposalGateEvidence: ProposalGateEvidenceRow[] = []
  if (compositeEvidence !== null) {
    for (const proposal of proposals) {
      const proposalId = asString(proposal['proposalId'])
      if (proposalId === null) continue
      const gate = compositeEvidence.proposals[proposalId]
      if (gate === undefined) continue
      const source = isRecord(proposal['source']) ? proposal['source'] : null
      const rawSide = asString(proposal['positionSide'])
      const positionSide = rawSide === 'SHORT' ? 'SHORT' : rawSide === 'LONG' ? 'LONG' : 'LONG'
      proposalGateEvidence.push({
        proposalId,
        setup: source !== null ? asString(source['setup']) : null,
        positionSide,
        stopBeyondStructure: gate.stopBeyondStructure,
        stopTouchedSinceStructure: gate.stopTouchedSinceStructure,
        deterministicTargetObstruction: gate.deterministicTargetObstruction,
      })
    }
  }

  return {
    schemaVersion: jevReceiptObservabilitySchemaVersion,
    requestId,
    cycleId,
    symbol,
    observedAt,
    bidMicros,
    askMicros,
    capitalMicros,
    dispositionStatus,
    jevStatus,
    jevModel,
    jevStartedAt,
    jevCompletedAt,
    jevAnswers,
    proposals,
    protocolSchemaVersion,
    spreadBps: computeSpreadBps(bidMicros, askMicros),
    displayedBidQuantityAtoms,
    displayedBidShares,
    displayedAskShares,
    quoteAgeMs,
    quoteFeed,
    tradeAnchoredPriceMicros,
    compositeEvidenceVersion: compositeEvidence?.schemaVersion ?? null,
    proposalGateEvidence,
    allProposalsStopBeyondStructure:
      proposalGateEvidence.length === 0 ? null : proposalGateEvidence.every((entry) => entry.stopBeyondStructure),
    anyProposalStopTouchedSinceStructure:
      proposalGateEvidence.length === 0 ? null : proposalGateEvidence.some((entry) => entry.stopTouchedSinceStructure),
    anyProposalDeterministicTargetObstructed:
      proposalGateEvidence.length === 0
        ? null
        : proposalGateEvidence.some((entry) => entry.deterministicTargetObstruction === 'PRESENT'),
    macroLongRegime: macroLong !== null ? asString(macroLong['regime']) : null,
    macroLongMultiplierBps: macroLong !== null ? asFiniteNumber(macroLong['multiplierBps']) : null,
    macroShortRegime: macroShort !== null ? asString(macroShort['regime']) : null,
    macroShortMultiplierBps: macroShort !== null ? asFiniteNumber(macroShort['multiplierBps']) : null,
    preMarket: summarizePreMarketBars(
      input.preMarketBars,
      symbol,
      observedAt,
      input.regularOpenAt,
      input.priorRegularCloseMicros,
    ),
  }
}

const escapeTsvCell = (value: string | number | boolean | null): string => {
  if (value === null) return ''
  return String(value).replaceAll('\t', ' ').replaceAll('\r', ' ').replaceAll('\n', ' ')
}

export const renderJevReceiptObservabilityTsv = (rows: readonly JevReceiptObservabilityRow[]): string => {
  const lines = [observabilityTsvColumns.join('\t')]
  for (const row of rows) {
    lines.push(
      [
        row.requestId,
        row.cycleId,
        row.symbol,
        row.observedAt,
        row.bidMicros,
        row.askMicros,
        row.capitalMicros,
        row.dispositionStatus,
        row.jevStatus,
        row.jevModel,
        row.jevStartedAt,
        row.jevCompletedAt,
        JSON.stringify(row.jevAnswers),
        JSON.stringify(row.proposals),
        row.protocolSchemaVersion,
        row.spreadBps,
        row.displayedBidQuantityAtoms,
        row.displayedBidShares,
        row.displayedAskShares,
        row.quoteAgeMs,
        row.quoteFeed,
        row.tradeAnchoredPriceMicros,
        row.compositeEvidenceVersion,
        JSON.stringify(row.proposalGateEvidence),
        row.allProposalsStopBeyondStructure,
        row.anyProposalStopTouchedSinceStructure,
        row.anyProposalDeterministicTargetObstructed,
        row.macroLongRegime,
        row.macroLongMultiplierBps,
        row.macroShortRegime,
        row.macroShortMultiplierBps,
        row.preMarket.feed,
        row.preMarket.barCount,
        row.preMarket.rangeBps,
        row.preMarket.volume,
        row.preMarket.gapFromPriorCloseBps,
      ]
        .map(escapeTsvCell)
        .join('\t'),
    )
  }
  return lines.join('\n')
}

export const renderJevReceiptObservabilityJson = (rows: readonly JevReceiptObservabilityRow[]): string =>
  JSON.stringify(
    {
      schemaVersion: jevReceiptObservabilityExportSchemaVersion,
      rowCount: rows.length,
      rows,
    },
    null,
    2,
  )

const DbReceiptRowSchema = Schema.Struct({
  requestPayload: Schema.Unknown,
  receiptPayload: Schema.NullOr(Schema.Unknown),
  observationQuotes: Schema.NullOr(Schema.Array(Schema.Unknown)),
  preMarketBars: Schema.NullOr(Schema.Array(Schema.Unknown)),
})

export const readJevReceiptObservability = (sql: PgClient.PgClient, accountId: string, sessionDate: string) =>
  sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`
      yield* sql`SET LOCAL statement_timeout = '25s'`
      yield* sql`SET LOCAL lock_timeout = '2s'`
      const rawRows = yield* sql`
        SELECT
          req.payload AS "requestPayload",
          rec.payload AS "receiptPayload",
          (
            SELECT jsonb_agg(q)
            FROM intraday_candidate_observations obs
            CROSS JOIN LATERAL jsonb_array_elements(COALESCE(obs.payload #> '{rows,quotes}', '[]'::jsonb)) q
            WHERE obs.cycle_id = req.cycle_id
              AND obs.observed_at = (req.payload->>'observedAt')::timestamptz
              AND obs.payload->>'authorityGenerationHash' = req.authority_generation_hash
              AND obs.payload->>'observedAt' = req.payload->>'observedAt'
              AND obs.payload->'manifest'->>'observedAt' = req.payload->>'observedAt'
              AND obs.payload->'manifest'->>'snapshotId' = req.snapshot_id
              AND obs.payload->'manifest'->'candidateSymbols' ? req.symbol
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(COALESCE(obs.payload->'manifest'->'candidateExclusions', '[]'::jsonb)) AS excluded
                WHERE excluded->>'symbol' = req.symbol
              )
              AND q->>'symbol' = req.symbol
              AND (q->>'event_at')::timestamptz <= (req.payload->>'observedAt')::timestamptz
          ) AS "observationQuotes",
          (
            SELECT jsonb_agg(b)
            FROM intraday_candidate_observations obs
            CROSS JOIN LATERAL jsonb_array_elements(COALESCE(obs.payload #> '{rows,bars}', '[]'::jsonb)) b
            WHERE obs.cycle_id = req.cycle_id
              AND obs.observed_at = (req.payload->>'observedAt')::timestamptz
              AND obs.payload->>'authorityGenerationHash' = req.authority_generation_hash
              AND obs.payload->>'observedAt' = req.payload->>'observedAt'
              AND obs.payload->'manifest'->>'observedAt' = req.payload->>'observedAt'
              AND obs.payload->'manifest'->>'snapshotId' = req.snapshot_id
              AND obs.payload->'manifest'->'candidateSymbols' ? req.symbol
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(COALESCE(obs.payload->'manifest'->'candidateExclusions', '[]'::jsonb)) AS excluded
                WHERE excluded->>'symbol' = req.symbol
              )
              AND b->>'symbol' = req.symbol
              AND b->>'market_session' = 'pre'
              AND (b->>'event_at')::timestamptz <= (req.payload->>'observedAt')::timestamptz
          ) AS "preMarketBars"
        FROM autonomous_cycles c
        JOIN jev_evaluation_requests req ON req.cycle_id = c.cycle_id
        LEFT JOIN jev_evaluation_receipts rec ON rec.request_id = req.request_id
        WHERE c.account_id = ${accountId}
          AND c.execution_session_date = ${sessionDate}::date
          AND c.strategy_name = 'jev'
        ORDER BY (req.payload->>'observedAt')::timestamptz, req.symbol, req.request_id
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(DbReceiptRowSchema))))
      return rawRows.map((row) =>
        extractJevReceiptObservabilityRow({
          requestPayload: isRecord(row.requestPayload) ? row.requestPayload : {},
          receiptPayload: isRecord(row.receiptPayload) ? row.receiptPayload : null,
          observationQuotes: (row.observationQuotes ?? []).filter(
            (q): q is ObservationQuoteInput =>
              isRecord(q) && typeof q['symbol'] === 'string' && typeof q['event_at'] === 'string',
          ),
          preMarketBars: (row.preMarketBars ?? []).filter(
            (b): b is PreMarketBarInput =>
              isRecord(b) && typeof b['symbol'] === 'string' && typeof b['event_at'] === 'string',
          ),
        }),
      )
    }),
  )

const usage =
  'Usage: bun services/bayn/tools/jev/receipt-observability-export.ts (--fixture PATH | --session YYYY-MM-DD --account ID) [--format json|tsv]'

const FixtureSchema = Schema.Struct({
  rows: Schema.Array(Schema.Unknown),
})

export const runJevReceiptObservabilityExport = (argv: readonly string[]) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    const print = (text: string) => Stream.run(Stream.make(`${text}\n`), stdio.stdout())
    if (argv.length === 1 && argv[0] === '--help') return yield* print(usage)
    const parsed = yield* Effect.try({
      try: () =>
        parseArgs({
          args: [...argv],
          options: {
            fixture: { type: 'string' },
            session: { type: 'string' },
            account: { type: 'string' },
            format: { type: 'string' },
          },
        }),
      catch: () => new ReceiptObservabilityError({ message: usage }),
    })
    const { fixture, session, account, format } = parsed.values
    const outputFormat = format ?? 'json'
    if (outputFormat !== 'json' && outputFormat !== 'tsv')
      return yield* new ReceiptObservabilityError({ message: usage })
    let rows: readonly JevReceiptObservabilityRow[]
    if (fixture !== undefined) {
      if (session !== undefined || account !== undefined)
        return yield* new ReceiptObservabilityError({ message: usage })
      const fs = yield* FileSystem.FileSystem
      const text = yield* fs.readFileString(fixture)
      const decoded = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(FixtureSchema),
        strictParseOptions,
      )(text).pipe(Effect.mapError(() => new ReceiptObservabilityError({ message: 'Invalid fixture JSON' })))
      rows = decoded.rows
        .filter((entry): entry is Record<string, unknown> => isRecord(entry) && isRecord(entry['requestPayload']))
        .map((entry) =>
          extractJevReceiptObservabilityRow({
            requestPayload: entry['requestPayload'] as Record<string, unknown>,
            receiptPayload: isRecord(entry['receiptPayload']) ? entry['receiptPayload'] : null,
            observationQuotes: Array.isArray(entry['observationQuotes'])
              ? (entry['observationQuotes'].filter(
                  (q): q is ObservationQuoteInput =>
                    isRecord(q) && typeof q['symbol'] === 'string' && typeof q['event_at'] === 'string',
                ) as ObservationQuoteInput[])
              : undefined,
            preMarketBars: Array.isArray(entry['preMarketBars'])
              ? (entry['preMarketBars'].filter(
                  (b): b is PreMarketBarInput =>
                    isRecord(b) && typeof b['symbol'] === 'string' && typeof b['event_at'] === 'string',
                ) as PreMarketBarInput[])
              : undefined,
            priorRegularCloseMicros: asBigIntString(entry['priorRegularCloseMicros']),
            regularOpenAt: asString(entry['regularOpenAt']),
          }),
        )
    } else {
      if (
        session === undefined ||
        account === undefined ||
        !Schema.is(IsoDateSchema)(session) ||
        !Schema.is(StrictNonEmptyStringSchema)(account)
      )
        return yield* new ReceiptObservabilityError({ message: usage })
      const config = yield* researchReaderConfig
      rows = yield* Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* readJevReceiptObservability(sql, account, session)
      }).pipe(
        // @effect-diagnostics-next-line strictEffectProvide:off -- CLI owns read-only DB pool
        Effect.provide(PostgresClientLive({ operationTimeoutMs: 30_000, postgres: config })),
      )
    }
    yield* print(
      outputFormat === 'tsv' ? renderJevReceiptObservabilityTsv(rows) : renderJevReceiptObservabilityJson(rows),
    )
  })

if (import.meta.main)
  NodeRuntime.runMain(
    runJevReceiptObservabilityExport(process.argv.slice(2)).pipe(
      Effect.tapCause((cause) => Effect.logError(cause)),
      // @effect-diagnostics-next-line strictEffectProvide:off -- CLI owns filesystem and stdout resources
      Effect.provide(Layer.mergeAll(NodeServices.layer, Logger.layer([Logger.withConsoleError(Logger.formatJson)]))),
    ),
    { disableErrorReporting: true },
  )
