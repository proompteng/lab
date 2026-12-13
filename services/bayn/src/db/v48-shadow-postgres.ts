import { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'

import { canonicalJsonEqualV1 } from '../hash'
import type { V48ReplayInput } from '../intraday-replay/v48'
import type { JevInference } from '../jev/client'
import { JevInferenceSchema } from '../jev/contract'
import {
  v48DeterministicCoreIdentity as identity,
  v48DeterministicCoreProtocolDocument as protocol,
} from '../jev/protocol'
import { V48CorporateActionsSchema, extendsV48CorporateActions } from '../jev/v48-corporate-actions'
import { V48CutSchema, type PreparedV48Cut } from '../jev/v48-cut'
import type { V48Result } from '../jev/v48-decision'
import { V48ReplacementSchema } from '../jev/v48-management'
import {
  V48NativeSourceSchema,
  readV48ShadowDay,
  settleV48ShadowDay,
  v48Failure,
  v48Hash,
  type V48NativeSource,
  type V48ShadowDay,
} from '../jev/v48-source'
import { IsoDateSchema, Sha256Schema, strictParseOptions } from '../schemas'
import { currentUtcInstant } from '../time'

const { protocolHash } = identity
const session = Schema.Struct({
  calendar: V48NativeSourceSchema.fields.calendar,
  observedAt: V48NativeSourceSchema.fields.observedAt,
})
const recordedCut = Schema.Struct({
  cut: Schema.Struct({
    source: Schema.Struct({ calendar: V48NativeSourceSchema.fields.calendar }),
    book: Schema.Struct({ held: Schema.Array(Schema.Unknown) }),
  }),
  history: Schema.Array(Schema.Struct({ hash: Sha256Schema })),
  replacements: Schema.Array(V48ReplacementSchema),
  management: Schema.Array(
    Schema.Struct({ action: Schema.String, slot: Schema.optionalKey(V48ReplacementSchema.fields.slot) }),
  ),
})

const isFlatStatus = (status: string) => status === 'hard_flat' || status === 'missed_flat'

const extendsCutPrefix = (source: V48NativeSource, before: V48NativeSource, beforeMinute: number) => {
  if (
    !canonicalJsonEqualV1(before.calendar, source.calendar) ||
    !canonicalJsonEqualV1(before.previousClose, source.previousClose) ||
    !canonicalJsonEqualV1(before.preOpen ?? {}, source.preOpen ?? {}) ||
    before.observedAt > source.observedAt ||
    !extendsV48CorporateActions(
      source.corporateActions,
      before.corporateActions,
      source.calendar.date,
      source.observedAt,
      before.observedAt,
    )
  )
    return false
  const expectedLengths = [
    ['one', beforeMinute + 1],
    ['five', Math.floor((beforeMinute + 1) / 5)],
  ] as const
  for (const [key, beforeLength] of expectedLengths) {
    for (const [name, series] of Object.entries(before[key]))
      if (!canonicalJsonEqualV1(series, source[key][name]?.slice(0, series.length))) return false
    for (const [name, series] of Object.entries(source[key]))
      if (before[key][name] === undefined && !series.slice(0, beforeLength).every((bar) => bar === null)) return false
  }
  return true
}

const extendsFlatPrefix = (
  source: V48NativeSource,
  before: V48NativeSource,
  beforeMinute: number,
  beforeWasComplete: boolean,
) => {
  if (
    !canonicalJsonEqualV1(before.calendar, source.calendar) ||
    !canonicalJsonEqualV1(before.previousClose, source.previousClose) ||
    before.observedAt > source.observedAt ||
    !extendsV48CorporateActions(
      source.corporateActions,
      before.corporateActions,
      source.calendar.date,
      source.observedAt,
      before.observedAt,
      { allowStaleAsOf: true },
    )
  )
    return false
  const beforePreOpen = before.preOpen ?? {}
  for (const [name, series] of Object.entries(source.preOpen ?? {})) {
    const priorSeries = beforePreOpen[name]
    if (priorSeries !== undefined ? !canonicalJsonEqualV1(priorSeries, series) : beforeWasComplete) return false
  }
  const expectedLengths = [
    ['one', beforeMinute + 1],
    ['five', Math.floor((beforeMinute + 1) / 5)],
  ] as const
  for (const [key, beforeLength] of expectedLengths) {
    for (const [name, series] of Object.entries(source[key])) {
      const priorSeries = before[key][name]
      if (priorSeries !== undefined) {
        if (!canonicalJsonEqualV1(priorSeries, series.slice(0, priorSeries.length))) return false
      } else if (beforeWasComplete && !series.slice(0, beforeLength).every((bar) => bar === null)) return false
    }
  }
  return true
}

const extendsSettlementPrefix = (source: V48NativeSource, before: V48NativeSource) => {
  if (
    !canonicalJsonEqualV1(before.calendar, source.calendar) ||
    !canonicalJsonEqualV1(before.previousClose, source.previousClose) ||
    before.observedAt > source.observedAt ||
    !extendsV48CorporateActions(
      source.corporateActions,
      before.corporateActions,
      source.calendar.date,
      source.observedAt,
      before.observedAt,
    )
  )
    return false
  for (const [name, series] of Object.entries(before.preOpen ?? {}))
    if (!canonicalJsonEqualV1(series, source.preOpen?.[name])) return false
  for (const key of ['one', 'five'] as const) {
    for (const [name, series] of Object.entries(before[key])) {
      const settled = source[key][name]
      if (settled === undefined) return false
      if (
        key === 'one' &&
        settled.length === protocol.native.openingMinutes &&
        series.length > protocol.native.openingMinutes
      ) {
        if (!canonicalJsonEqualV1(series.slice(0, protocol.native.openingMinutes), settled)) return false
      } else if (!canonicalJsonEqualV1(series, settled.slice(0, series.length))) return false
    }
  }
  return true
}

export const makeV48ShadowStore = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  // Cache only content-addressed, verified and frozen completed sessions. Never cache a mutable "latest" window.
  const cache = new Map<string, V48ShadowDay>()
  const load = (hashes: readonly string[]) =>
    Effect.gen(function* () {
      const loaded = new Map<string, V48ShadowDay>()
      const missing: string[] = []
      for (const hash of hashes) {
        if (loaded.has(hash)) continue
        const hit = cache.get(hash)
        if (hit !== undefined) loaded.set(hash, hit)
        else missing.push(hash)
      }
      const uniqueMissing = [...new Set(missing)]
      if (uniqueMissing.length > 0) {
        const rows = yield* sql<{ history_hash: string; document: unknown }>`
          SELECT history_hash, document FROM v48_shadow_history
          WHERE protocol_hash = ${protocolHash} AND history_hash = ANY(${uniqueMissing}::text[])`
        const byHash = new Map(rows.map((row) => [row.history_hash, row.document]))
        for (const hash of uniqueMissing) {
          const document = byHash.get(hash)
          if (document === undefined) return yield* v48Failure('Missing v48 shadow history')
          const day = yield* Effect.try({
            try: () => readV48ShadowDay(document, hash),
            catch: (cause) => v48Failure('Invalid v48 shadow history', cause),
          })
          if (cache.size >= protocol.risk.lookback) cache.delete(cache.keys().next().value!)
          cache.set(hash, day)
          loaded.set(hash, day)
        }
      }
      return hashes.map((hash) => loaded.get(hash)!)
    })

  const priorKeys = (date: string, openAt: string) =>
    Effect.gen(function* () {
      const rows = yield* sql<{ history_hash: string }>`
        SELECT history_hash FROM v48_shadow_history
        WHERE protocol_hash = ${protocolHash} AND session_date < ${date}::date
          AND (document #>> '{source,observedAt}')::timestamptz < ${openAt}::timestamptz
        ORDER BY session_date DESC LIMIT ${protocol.risk.lookback}`
      return rows.map((row) => row.history_hash).reverse()
    })

  const prior = (date: string, openAt: string) => Effect.flatMap(priorKeys(date, openAt), load)
  const latest = (date: string) => sql<{
    decision_minute: number
    status: string
    prepared_at: string
    prior: unknown
  }>`
    SELECT decision_minute, document->>'status' AS status, document->>'preparedAt' AS prepared_at, document->'cut' AS prior
    FROM v48_shadow_cuts
    WHERE protocol_hash = ${protocolHash} AND session_date = ${date}::date
    ORDER BY decision_minute DESC LIMIT 1`
  const dayPrefixCuts = (date: string) => sql<{
    decision_minute: number
    status: string
    prepared_at: string
    prior: unknown
  }>`
    WITH last_normal AS (
      SELECT decision_minute FROM v48_shadow_cuts
      WHERE protocol_hash = ${protocolHash} AND session_date = ${date}::date
        AND document->>'status' NOT IN ('hard_flat', 'missed_flat')
      ORDER BY decision_minute DESC LIMIT 1
    )
    SELECT decision_minute, document->>'status' AS status, document->>'preparedAt' AS prepared_at, document->'cut' AS prior
    FROM v48_shadow_cuts
    WHERE protocol_hash = ${protocolHash} AND session_date = ${date}::date
      AND decision_minute >= COALESCE((SELECT decision_minute FROM last_normal), 0)
    ORDER BY decision_minute ASC`
  const verifyDayCorporateActions = (source: V48NativeSource, allowStaleAsOf = false) =>
    Effect.gen(function* () {
      if (source.corporateActions === null) return
      const rows = yield* sql<{ observed_at: string; corporate_actions: unknown }>`
        SELECT document #>> '{cut,source,observedAt}' AS observed_at,
          document #> '{cut,source,corporateActions}' AS corporate_actions
        FROM v48_shadow_cuts
        WHERE protocol_hash = ${protocolHash} AND session_date = ${source.calendar.date}::date
          AND document #> '{cut,source,corporateActions}' IS NOT NULL
          AND document #> '{cut,source,corporateActions}' <> 'null'::jsonb
        ORDER BY decision_minute ASC`
      for (const row of rows) {
        const previous = yield* Schema.decodeUnknownEffect(
          V48CorporateActionsSchema,
          strictParseOptions,
        )(row.corporate_actions)
        if (
          !extendsV48CorporateActions(
            source.corporateActions,
            previous,
            source.calendar.date,
            source.observedAt,
            row.observed_at,
            { allowStaleAsOf },
          )
        )
          return yield* v48Failure('Revised or contradictory corporate-action evidence')
      }
    })
  // Serialize this challenger's append only. No provider, price fetch or strategy calculation under a lock.
  const lock = sql`SELECT pg_advisory_xact_lock(hashtextextended(${'v48-shadow:' + protocolHash}, 0))`
  const verifyWindow = (source: V48NativeSource, keys: readonly string[]) =>
    Effect.gen(function* () {
      const current = yield* priorKeys(source.calendar.date, source.calendar.regularOpenAt)
      if (!canonicalJsonEqualV1(keys, current)) return yield* v48Failure('Shadow history changed during preparation')
    })

  const readReplacements = (date: string, beforeMinute?: number) =>
    Effect.gen(function* () {
      const rows = yield* sql<{ slot: number; item: unknown }>`
        SELECT b.slot, item
        FROM v48_shadow_be30 b
        JOIN v48_shadow_cuts c USING (protocol_hash, session_date, cut_hash)
        JOIN v48_shadow_decisions d USING (cut_hash)
        CROSS JOIN LATERAL jsonb_array_elements(d.document->'management') item
        WHERE b.protocol_hash = ${protocolHash} AND b.session_date = ${date}::date
          AND (${beforeMinute ?? null}::smallint IS NULL OR c.decision_minute < ${beforeMinute ?? null}::smallint)
          AND item->>'action' = 'replace'
          AND jsonb_typeof(item->'slot') = 'number'
          AND item->>'slot' ~ '^(0|[1-9][0-9]*)$'
          AND (item->>'slot')::int = b.slot
        ORDER BY b.slot`
      const [expected] = yield* sql<{ count: number }>`
        SELECT count(*)::int AS count
        FROM v48_shadow_be30 b
        JOIN v48_shadow_cuts c USING (protocol_hash, session_date, cut_hash)
        WHERE b.protocol_hash = ${protocolHash} AND b.session_date = ${date}::date
          AND (${beforeMinute ?? null}::smallint IS NULL OR c.decision_minute < ${beforeMinute ?? null}::smallint)`
      if (rows.length !== (expected?.count ?? 0) || new Set(rows.map((row) => row.slot)).size !== rows.length)
        return yield* v48Failure('Contradictory v48 BE30 lineage')
      return yield* Schema.decodeUnknownEffect(Schema.Array(V48ReplacementSchema))(rows.map((row) => row.item))
    })

  const settle = (source: unknown) =>
    Effect.gen(function* () {
      const { calendar, observedAt } = yield* Schema.decodeUnknownEffect(session)(source)
      if (Date.parse(observedAt) > Date.parse(yield* currentUtcInstant))
        return yield* v48Failure('Cannot settle a future session')
      const history = yield* prior(calendar.date, calendar.regularOpenAt)
      const day = yield* Effect.fromResult(settleV48ShadowDay(source, history))
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* lock
          const [row] = yield* sql<{ history_hash: string }>`SELECT history_hash FROM v48_shadow_history
            WHERE protocol_hash = ${protocolHash} AND session_date = ${calendar.date}::date`
          if (row !== undefined) {
            if (row.history_hash !== day.hash) return yield* v48Failure('Conflicting v48 settlement')
            return
          }
          const later = yield* sql`
            SELECT 1 FROM v48_shadow_history WHERE protocol_hash = ${protocolHash} AND session_date > ${calendar.date}::date
            UNION ALL
            SELECT 1 FROM v48_shadow_cuts WHERE protocol_hash = ${protocolHash} AND session_date > ${calendar.date}::date
            LIMIT 1`
          if (later.length !== 0) return yield* v48Failure('Cannot backfill a window already used by the challenger')
          yield* verifyWindow(day.document.source, day.document.priorHashes)
          const cuts = yield* dayPrefixCuts(calendar.date)
          for (const entry of cuts) {
            const previous = yield* Schema.decodeUnknownEffect(V48CutSchema)(entry.prior)
            if (!extendsSettlementPrefix(day.document.source, previous.source))
              return yield* v48Failure('Revised settlement prefix')
          }
          yield* verifyDayCorporateActions(day.document.source)
          yield* sql`INSERT INTO v48_shadow_history (protocol_hash, session_date, history_hash, document)
            VALUES (${protocolHash}, ${calendar.date}::date, ${day.hash}, ${sql.json(day.document)})`
        }),
      )
      return { session: calendar.date, hash: day.hash, returns: day.document.returns }
    })

  const replacements = (date: string) => readReplacements(date)

  const reserve = (prepared: PreparedV48Cut) =>
    Effect.gen(function* () {
      const {
        cut,
        status,
        preparedAt,
        replacements: recordedReplacements,
        history: recordedHistory,
      } = prepared.document
      if (prepared.document.identity.protocolHash !== protocolHash || v48Hash(prepared.document) !== prepared.cutHash)
        return yield* v48Failure('Invalid v48 cut digest or protocol identity')
      const date = cut.source.calendar.date
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* lock
          const [last] = yield* latest(date)
          if (last !== undefined) {
            if (last.decision_minute >= cut.decisionMinute) return false
            if (last.prepared_at > preparedAt) return yield* v48Failure('Revised native prefix or stale broker state')
            if (isFlatStatus(last.status) && !isFlatStatus(status))
              return yield* v48Failure('Cannot append a non-flat cut after closing flatten')
            const priors = isFlatStatus(last.status) ? yield* dayPrefixCuts(date) : [last]
            for (const entry of priors) {
              const previous = yield* Schema.decodeUnknownEffect(V48CutSchema)(entry.prior)
              if (previous.book.asOf > cut.book.asOf)
                return yield* v48Failure('Revised native prefix or stale broker state')
              if (isFlatStatus(status)) {
                const validSubscriptions =
                  cut.subscriptions.length === 0 ||
                  canonicalJsonEqualV1(
                    previous.subscriptions,
                    cut.subscriptions.slice(0, previous.subscriptions.length),
                  )
                if (
                  !validSubscriptions ||
                  !extendsFlatPrefix(cut.source, previous.source, entry.decision_minute, !isFlatStatus(entry.status))
                )
                  return yield* v48Failure('Revised native prefix or stale broker state')
              } else if (
                !canonicalJsonEqualV1(
                  previous.subscriptions,
                  cut.subscriptions.slice(0, previous.subscriptions.length),
                ) ||
                !extendsCutPrefix(cut.source, previous.source, entry.decision_minute)
              )
                return yield* v48Failure('Revised native prefix or stale broker state')
            }
          }
          yield* verifyDayCorporateActions(cut.source, isFlatStatus(status))
          const blocked = yield* sql<{ kind: 'history' | 'cut' }>`
            SELECT 'history' AS kind FROM v48_shadow_history
            WHERE protocol_hash = ${protocolHash} AND session_date >= ${date}::date
            UNION ALL
            SELECT 'cut' AS kind FROM v48_shadow_cuts
            WHERE protocol_hash = ${protocolHash} AND session_date > ${date}::date
            LIMIT 1`
          if (blocked.length !== 0)
            return yield* v48Failure(
              blocked[0]!.kind === 'history'
                ? 'Cannot append a cut to a settled session'
                : 'Cannot append a cut before a later session',
            )
          yield* verifyWindow(
            cut.source,
            recordedHistory.map((row) => row.hash),
          )
          if (cut.book.held.length === 0) {
            if (recordedReplacements.length !== 0)
              return yield* v48Failure('Shadow BE30 replacements changed during preparation')
          } else {
            if (!isFlatStatus(status)) {
              const pendingReplace = yield* sql`
                SELECT 1 FROM v48_shadow_cuts c
                LEFT JOIN v48_shadow_decisions d USING (cut_hash)
                WHERE c.protocol_hash = ${protocolHash} AND c.session_date = ${date}::date
                  AND d.cut_hash IS NULL
                  AND EXISTS (
                    SELECT 1 FROM jsonb_array_elements(c.document->'management') item
                    WHERE item->>'action' = 'replace'
                  )
                LIMIT 1`
              if (pendingReplace.length !== 0)
                return yield* v48Failure(
                  'Prior v48 BE30 replacement cut must complete before reserving another holding cut',
                )
            }
            const currentReplacements = yield* readReplacements(date)
            if (!canonicalJsonEqualV1(recordedReplacements, currentReplacements))
              return yield* v48Failure('Shadow BE30 replacements changed during preparation')
            const committedSlots = new Set(currentReplacements.map((item) => item.slot))
            const plannedReplaceSlots = prepared.document.management
              .filter((item) => item.action === 'replace')
              .map((item) => item.slot)
            if (
              new Set(plannedReplaceSlots).size !== plannedReplaceSlots.length ||
              plannedReplaceSlots.some((slot) => committedSlots.has(slot))
            )
              return yield* v48Failure('Duplicate v48 BE30 replacement slot')
          }
          yield* sql`INSERT INTO v48_shadow_cuts (protocol_hash, session_date, decision_minute, cut_hash, document)
            VALUES (${protocolHash}, ${date}::date, ${cut.decisionMinute}, ${prepared.cutHash}, ${sql.json(prepared.document)})`
          return true
        }),
      )
    })

  const recordInference = (cutHash: string, inference: JevInference) =>
    Effect.gen(function* () {
      const checked = yield* Schema.decodeUnknownEffect(
        JevInferenceSchema,
        strictParseOptions,
      )(inference).pipe(Effect.mapError((cause) => v48Failure('Invalid v48 inference receipt', cause)))
      if (v48Hash(checked.response) !== checked.responseHash)
        return yield* v48Failure('Invalid v48 inference response digest')
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* lock
          const rows = yield* sql`
            INSERT INTO v48_shadow_inferences (cut_hash, document)
            SELECT c.cut_hash, ${sql.json(checked)} FROM v48_shadow_cuts c
            WHERE c.cut_hash = ${cutHash} AND c.protocol_hash = ${protocolHash}
              AND c.batch_request_hash = ${checked.requestHash}
              AND NOT EXISTS (
                SELECT 1 FROM v48_shadow_history h
                WHERE h.protocol_hash = ${protocolHash} AND h.session_date >= c.session_date
              )
              AND NOT EXISTS (
                SELECT 1 FROM v48_shadow_cuts f
                WHERE f.protocol_hash = ${protocolHash} AND f.session_date = c.session_date
                  AND f.decision_minute > c.decision_minute
                  AND f.document->>'status' IN ('hard_flat', 'missed_flat')
              )
              AND NOT EXISTS (
                SELECT 1 FROM v48_shadow_decisions d WHERE d.cut_hash = c.cut_hash
              )
              AND NOT EXISTS (
                SELECT 1 FROM v48_shadow_inferences i WHERE i.cut_hash = c.cut_hash
              )
            RETURNING cut_hash`
          if (rows.length !== 1) return yield* v48Failure('No matching mutable v48 dispatch reservation')
        }),
      )
    })

  const complete = (prepared: PreparedV48Cut, result: V48Result) =>
    Effect.gen(function* () {
      const { decision, decisionHash } = result
      if (
        decision.cutHash !== prepared.cutHash ||
        v48Hash(decision) !== decisionHash ||
        !canonicalJsonEqualV1(decision.management, prepared.document.management)
      )
        return yield* v48Failure('Invalid v48 decision digest or cut binding')
      const date = prepared.document.cut.source.calendar.date
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* lock
          const [cutRow] = yield* sql<{
            session_date: string
            batch_request_hash: string | null
            management: unknown
            inference: unknown
            has_decision: boolean
            settled: boolean
            superseded_by_flat: boolean
          }>`
            SELECT c.session_date::text AS session_date,
              c.batch_request_hash,
              c.document->'management' AS management,
              i.document AS inference,
              EXISTS (SELECT 1 FROM v48_shadow_decisions d WHERE d.cut_hash = c.cut_hash) AS has_decision,
              EXISTS (
                SELECT 1 FROM v48_shadow_history h
                WHERE h.protocol_hash = ${protocolHash} AND h.session_date >= c.session_date
              ) AS settled,
              (
                c.document->>'status' NOT IN ('hard_flat', 'missed_flat')
                AND EXISTS (
                  SELECT 1 FROM v48_shadow_cuts f
                  WHERE f.protocol_hash = ${protocolHash} AND f.session_date = c.session_date
                    AND f.decision_minute > c.decision_minute
                    AND f.document->>'status' IN ('hard_flat', 'missed_flat')
                )
              ) AS superseded_by_flat
            FROM v48_shadow_cuts c
            LEFT JOIN v48_shadow_inferences i USING (cut_hash)
            WHERE c.cut_hash = ${prepared.cutHash} AND c.protocol_hash = ${protocolHash}`
          if (cutRow === undefined || cutRow.session_date !== date)
            return yield* v48Failure('No matching v48 cut reservation')
          if (cutRow.settled) return yield* v48Failure('Cannot complete a decision after session settlement')
          if (cutRow.superseded_by_flat)
            return yield* v48Failure('Cannot complete a pre-flatten decision after closing flatten')
          if (cutRow.has_decision) return yield* v48Failure('v48 decision already completed')
          if (!canonicalJsonEqualV1(cutRow.management, decision.management))
            return yield* v48Failure('Mismatched v48 decision management')
          if (cutRow.batch_request_hash === null && decision.outcome.jev !== null)
            return yield* v48Failure('Unexpected Jev outcome on cut without batch')
          const decisionInference = decision.outcome.jev?.inference ?? null
          if (!canonicalJsonEqualV1(cutRow.inference ?? null, decisionInference))
            return yield* v48Failure('Mismatched v48 inference receipt')
          yield* sql`INSERT INTO v48_shadow_decisions (cut_hash, decision_hash, document)
            VALUES (${prepared.cutHash}, ${decisionHash}, ${sql.json(decision)})`
          for (const command of decision.management)
            if (command.action === 'replace')
              yield* sql`INSERT INTO v48_shadow_be30 (protocol_hash, session_date, slot, cut_hash)
                VALUES (${protocolHash}, ${date}::date, ${command.slot}, ${prepared.cutHash})`
        }),
      )
    })

  const read = (date: string, minute: number) =>
    Effect.gen(function* () {
      if (!Schema.is(IsoDateSchema)(date) || !Number.isInteger(minute) || minute < 0 || minute >= 390)
        return yield* v48Failure('Invalid v48 replay coordinate')
      const [row] = yield* sql<{ document: unknown; cut_hash: string; decision_hash: string; decision: unknown }>`
        SELECT c.cut_hash, c.document, d.decision_hash, d.document AS decision
        FROM v48_shadow_cuts c JOIN v48_shadow_decisions d USING (cut_hash)
        LEFT JOIN v48_shadow_inferences i USING (cut_hash)
        WHERE c.protocol_hash = ${protocolHash} AND c.session_date = ${date}::date AND c.decision_minute = ${minute}
          AND NULLIF(d.document #> '{outcome,jev,inference}', 'null'::jsonb) IS NOT DISTINCT FROM i.document
          AND (i.cut_hash IS NULL OR i.document->>'requestHash' = c.batch_request_hash)`
      if (row === undefined) return yield* v48Failure('No completed v48 decision; do not redispatch a reserved cut')
      const recorded = yield* Schema.decodeUnknownEffect(recordedCut)(row.document)
      if (recorded.cut.source.calendar.date !== date) return yield* v48Failure('Mismatched v48 cut session date')
      const historyHashes = recorded.history.map((item) => item.hash)
      const expectedHistory = yield* priorKeys(date, recorded.cut.source.calendar.regularOpenAt)
      if (!canonicalJsonEqualV1(historyHashes, expectedHistory))
        return yield* v48Failure('Incomplete or mismatched v48 shadow history window')
      const expectedReplacements = recorded.cut.book.held.length === 0 ? [] : yield* readReplacements(date, minute)
      if (!canonicalJsonEqualV1(recorded.replacements, expectedReplacements))
        return yield* v48Failure('Contradictory v48 BE30 replacements')
      const be30Rows = yield* sql<{ slot: number }>`
        SELECT slot FROM v48_shadow_be30
        WHERE protocol_hash = ${protocolHash} AND session_date = ${date}::date AND cut_hash = ${row.cut_hash}
        ORDER BY slot`
      const expectedSlots = recorded.management
        .filter((item) => item.action === 'replace')
        .map((item) => item.slot)
        .sort((a, b) => (a ?? -1) - (b ?? -1))
      if (
        !canonicalJsonEqualV1(
          be30Rows.map((item) => item.slot),
          expectedSlots,
        )
      )
        return yield* v48Failure('Contradictory v48 BE30 commit rows')
      const history = yield* load(historyHashes)
      return {
        cutHash: row.cut_hash,
        document: row.document,
        decisionHash: row.decision_hash,
        decision: row.decision,
        history,
      } satisfies V48ReplayInput
    })

  return { prior, settle, replacements, reserve, recordInference, complete, read }
})
