import { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'

import { canonicalJsonEqualV1 } from '../hash'
import type { V48ReplayInput } from '../intraday-replay/v48'
import type { JevInference } from '../jev/client'
import {
  v48DeterministicCoreIdentity as identity,
  v48DeterministicCoreProtocolDocument as protocol,
} from '../jev/protocol'
import { V48CutSchema, type PreparedV48Cut } from '../jev/v48-cut'
import type { V48Result } from '../jev/v48-decision'
import { V48ReplacementSchema } from '../jev/v48-management'
import {
  V48NativeSourceSchema,
  readV48ShadowDay,
  settleV48ShadowDay,
  v48Failure,
  type V48NativeSource,
  type V48ShadowDay,
} from '../jev/v48-source'
import { Sha256Schema } from '../schemas'
import { currentUtcInstant } from '../time'

const { protocolHash } = identity
const historyKeys = Schema.Struct({ history: Schema.Array(Schema.Struct({ hash: Sha256Schema })) })
const session = Schema.Struct({
  calendar: V48NativeSourceSchema.fields.calendar,
  observedAt: V48NativeSourceSchema.fields.observedAt,
})

const extendsPrefix = (source: V48NativeSource, before: V48NativeSource) => {
  if (
    !canonicalJsonEqualV1(before.calendar, source.calendar) ||
    !canonicalJsonEqualV1(before.previousClose, source.previousClose) ||
    !canonicalJsonEqualV1(before.preOpen ?? {}, source.preOpen ?? {}) ||
    before.observedAt > source.observedAt
  )
    return false
  for (const key of ['one', 'five'] as const)
    for (const [name, series] of Object.entries(before[key]))
      if (!canonicalJsonEqualV1(series, source[key][name]?.slice(0, series.length))) return false
  return true
}

export const makeV48ShadowStore = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  // Cache only content-addressed, verified and frozen completed sessions. Never cache a mutable "latest" window.
  const cache = new Map<string, V48ShadowDay>()
  const load = (hashes: readonly string[]) =>
    Effect.forEach(hashes, (hash) =>
      Effect.gen(function* () {
        const hit = cache.get(hash)
        if (hit !== undefined) return hit
        const [row] = yield* sql<{ document: unknown }>`
          SELECT document FROM v48_shadow_history WHERE protocol_hash = ${protocolHash} AND history_hash = ${hash}`
        if (row === undefined) return yield* v48Failure('Missing v48 shadow history')
        const day = yield* Effect.try({
          try: () => readV48ShadowDay(row.document, hash),
          catch: (cause) => v48Failure('Invalid v48 shadow history', cause),
        })
        if (cache.size >= protocol.risk.lookback) cache.delete(cache.keys().next().value!)
        cache.set(hash, day)
        return day
      }),
    )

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
  const latest = (date: string) => sql<{ decision_minute: number; prior: unknown }>`
    SELECT decision_minute, document->'cut' AS prior FROM v48_shadow_cuts
    WHERE protocol_hash = ${protocolHash} AND session_date = ${date}::date
    ORDER BY decision_minute DESC LIMIT 1`
  // Serialize this challenger's append only. No provider, price fetch or strategy calculation under a lock.
  const lock = sql`SELECT pg_advisory_xact_lock(hashtextextended(${'v48-shadow:' + protocolHash}, 0))`
  const verifyWindow = (source: V48NativeSource, keys: readonly string[]) =>
    Effect.gen(function* () {
      const current = yield* priorKeys(source.calendar.date, source.calendar.regularOpenAt)
      if (!canonicalJsonEqualV1(keys, current)) return yield* v48Failure('Shadow history changed during preparation')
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
          const [last] = yield* latest(calendar.date)
          if (last !== undefined) {
            const previous = yield* Schema.decodeUnknownEffect(V48CutSchema)(last.prior)
            if (!extendsPrefix(day.document.source, previous.source))
              return yield* v48Failure('Revised settlement prefix')
          }
          yield* sql`INSERT INTO v48_shadow_history (protocol_hash, session_date, history_hash, document)
            VALUES (${protocolHash}, ${calendar.date}::date, ${day.hash}, ${sql.json(day.document)})`
        }),
      )
      return { session: calendar.date, hash: day.hash, returns: day.document.returns }
    })

  const replacements = (date: string) =>
    Effect.gen(function* () {
      const rows = yield* sql<{ item: unknown }>`
        SELECT item FROM v48_shadow_be30 b JOIN v48_shadow_decisions d USING (cut_hash)
        CROSS JOIN LATERAL jsonb_array_elements(d.document->'management') item
        WHERE b.protocol_hash = ${protocolHash} AND b.session_date = ${date}::date
          AND item->>'action' = 'replace' AND (item->>'slot')::int = b.slot
        ORDER BY b.slot`
      return yield* Schema.decodeUnknownEffect(Schema.Array(V48ReplacementSchema))(rows.map((row) => row.item))
    })

  const reserve = (prepared: PreparedV48Cut) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const { cut } = prepared.document
        const date = cut.source.calendar.date
        yield* lock
        const [last] = yield* latest(date)
        if (last !== undefined) {
          if (last.decision_minute >= cut.decisionMinute) return false
          const previous = yield* Schema.decodeUnknownEffect(V48CutSchema)(last.prior)
          if (
            previous.book.asOf > cut.book.asOf ||
            !canonicalJsonEqualV1(previous.subscriptions, cut.subscriptions.slice(0, previous.subscriptions.length)) ||
            !extendsPrefix(cut.source, previous.source)
          )
            return yield* v48Failure('Revised native prefix or stale broker state')
        }
        const settled = yield* sql`SELECT 1 FROM v48_shadow_history
          WHERE protocol_hash = ${protocolHash} AND session_date >= ${date}::date LIMIT 1`
        if (settled.length !== 0) return yield* v48Failure('Cannot append a cut to a settled session')
        yield* verifyWindow(
          cut.source,
          prepared.document.history.map((row) => row.hash),
        )
        yield* sql`INSERT INTO v48_shadow_cuts (protocol_hash, session_date, decision_minute, cut_hash, document)
          VALUES (${protocolHash}, ${date}::date, ${cut.decisionMinute}, ${prepared.cutHash}, ${sql.json(prepared.document)})`
        return true
      }),
    )

  const recordInference = (cutHash: string, inference: JevInference) =>
    Effect.gen(function* () {
      const rows = yield* sql`
        INSERT INTO v48_shadow_inferences (cut_hash, document)
        SELECT cut_hash, ${sql.json(inference)} FROM v48_shadow_cuts
        WHERE cut_hash = ${cutHash} AND protocol_hash = ${protocolHash}
          AND document #>> '{batch,requestHash}' = ${inference.requestHash}
        RETURNING cut_hash`
      if (rows.length !== 1) return yield* v48Failure('No matching v48 dispatch reservation')
    })

  const complete = (prepared: PreparedV48Cut, result: V48Result) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const { decision, decisionHash } = result
        yield* sql`INSERT INTO v48_shadow_decisions (cut_hash, decision_hash, document)
          VALUES (${prepared.cutHash}, ${decisionHash}, ${sql.json(decision)})`
        for (const command of decision.management)
          if (command.action === 'replace')
            yield* sql`INSERT INTO v48_shadow_be30 (protocol_hash, session_date, slot, cut_hash)
              VALUES (${protocolHash}, ${prepared.document.cut.source.calendar.date}::date, ${command.slot}, ${prepared.cutHash})`
      }),
    )

  const read = (date: string, minute: number) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{ document: unknown; cut_hash: string; decision_hash: string; decision: unknown }>`
        SELECT c.cut_hash, c.document, d.decision_hash, d.document AS decision
        FROM v48_shadow_cuts c JOIN v48_shadow_decisions d USING (cut_hash)
        LEFT JOIN v48_shadow_inferences i USING (cut_hash)
        WHERE c.protocol_hash = ${protocolHash} AND c.session_date = ${date}::date AND c.decision_minute = ${minute}
          AND NULLIF(d.document #> '{outcome,jev,inference}', 'null'::jsonb) IS NOT DISTINCT FROM i.document`
      if (row === undefined) return yield* v48Failure('No completed v48 decision; do not redispatch a reserved cut')
      const keys = yield* Schema.decodeUnknownEffect(historyKeys)(row.document)
      const history = yield* load(keys.history.map((item) => item.hash))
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
