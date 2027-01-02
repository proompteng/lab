import { PgClient } from '@effect/sql-pg'
import { Array as Arr, Effect, Exit, Layer, Option, Result, Schema } from 'effect'

import { operationalError } from '../errors'
import { canonicalHashV1Result } from '../hash'
import {
  decodeJevEvaluationRequest,
  isPreparedJevEvaluationRequestObject,
  type JevEvaluationRequest,
} from '../jev/evidence'
import { EntryInferenceJournal, type EntryHandoff, type EntryStageTransition } from '../jev/entry-inference'
import { decodeEntryHandoff, readTransitionVerifiedRequest } from '../jev/entry-inference-evidence'
import { usesXenonJevSystemOneFilter } from '../jev/protocol-features'
import type { AnySetupDefinition, CompiledServingPolicy } from '../jev/setups/types'
import { Sha256Schema, strictParseOptions } from '../schemas'
import {
  decodeStagedCheckpoint,
  decodeStagedCheckpointForRequest,
  type StagedDispatchClaim,
  type StagedTerminalReceipt,
  type StagedCheckpoint,
} from '../jev/staged-checkpoint'
import { verifyStagedCheckpointHandoff } from '../jev/staged-inference-cost-evidence'
import * as chartStages from '../jev/staged-chart-questions'
import { withObservedStage } from '../telemetry'
import { compareCodePoint } from '../compare'
import {
  getVerifiedRequestTuple,
  setVerifiedRequestTuple,
  type VerifiedEvaluationRequestTuple,
} from './jev-evaluation-read'

const failed = (cause: unknown) =>
  operationalError({
    component: 'database',
    operation: 'entry-inference-handoff',
    message: 'Provider handoff could not be durably verified',
    cause,
  })

const Matches = Schema.Tuple([Schema.Struct({ matches: Schema.Literal(true) })])
type LockedJournal = { readonly request: JevEvaluationRequest; readonly checkpoint: StagedCheckpoint }

export const recordEntryVisualClaim = (
  sql: PgClient.PgClient,
  input: StagedDispatchClaim,
  loaded: LockedJournal,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  Effect.gen(function* () {
    const { request, checkpoint } = loaded
    const existing = checkpoint.claims.find((row) => row.stage === input.stage)
    yield* Effect.fromResult(
      decodeStagedCheckpoint(
        request,
        {
          ...checkpoint,
          claims: [...checkpoint.claims.filter((row) => row.stage !== input.stage), input],
        },
        servingPolicy,
      ),
    )
    if (existing !== undefined) {
      yield* Schema.decodeUnknownEffect(Matches)(
        yield* sql`SELECT payload=${sql.json(input)} AS matches FROM jev_staged_dispatch_claims WHERE request_id=${input.requestId} AND stage=${input.stage}`,
      )
      return { dispatchAllowed: false }
    }
    const rows = yield* sql`INSERT INTO jev_staged_dispatch_claims (request_id, stage, claim_hash, payload)
        SELECT ${input.requestId}, ${input.stage}, ${input.claimHash}, ${sql.json(input)}
        FROM jev_evaluation_requests request JOIN autonomous_cycles cycle USING(cycle_id)
        WHERE request.request_id=${input.requestId}
          AND execution_account_commit_now(cycle.account_id) < ${input.expiresAt}::timestamptz
          AND NOT EXISTS (SELECT 1 FROM jev_evaluation_resolutions WHERE request_id=${input.requestId})
          AND NOT EXISTS (SELECT 1 FROM jev_inference_handoffs WHERE request_id=${input.requestId})
        RETURNING claim_hash`
    return { dispatchAllowed: rows.length === 1 }
  })

export const recordInitialEntryVisualClaims = (
  sql: PgClient.PgClient,
  entries: readonly { readonly request: JevEvaluationRequest; readonly claim: StagedDispatchClaim }[],
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  Effect.gen(function* () {
    if (entries.length === 0) return { dispatchAllowed: true }
    if (new Set(entries.map(({ claim }) => claim.requestId)).size !== entries.length)
      return yield* failed('Initial visual claims repeat a request identity')
    for (const { request, claim } of entries) {
      yield* Effect.fromResult(
        decodeStagedCheckpoint(request, { claims: [claim], terminals: [], skips: [] }, servingPolicy),
      )
    }
    const rows = yield* sql`INSERT INTO jev_staged_dispatch_claims (request_id, stage, claim_hash, payload)
      SELECT expected.request_id, expected.stage, expected.claim_hash, expected.payload
      FROM jsonb_to_recordset(${sql.json(
        entries.map(({ claim }) => ({
          request_id: claim.requestId,
          stage: claim.stage,
          claim_hash: claim.claimHash,
          expires_at: claim.expiresAt,
          payload: claim,
        })),
      )}::jsonb) AS expected(request_id text, stage text, claim_hash text, expires_at text, payload jsonb)
      JOIN jev_evaluation_requests request ON request.request_id = expected.request_id
      JOIN autonomous_cycles cycle USING (cycle_id)
      WHERE execution_account_commit_now(cycle.account_id) < expected.expires_at::timestamptz
        AND NOT EXISTS (SELECT 1 FROM jev_evaluation_resolutions WHERE request_id = expected.request_id)
        AND NOT EXISTS (SELECT 1 FROM jev_inference_handoffs WHERE request_id = expected.request_id)
      ORDER BY expected.request_id COLLATE "C", expected.stage COLLATE "C"
      RETURNING request_id`
    return { dispatchAllowed: rows.length === entries.length }
  })

const transitionId = (input: EntryStageTransition) =>
  input.terminal === null ? input.successor.handoff.requestId : input.terminal.requestId

export const makeEntryInferenceJournalWithOptions = (options?: {
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}) =>
  Effect.gen(function* () {
    const servingPolicy = options?.servingPolicy
    const sql = yield* PgClient.PgClient
    const commit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
          return yield* failed('Provider journal transitions must commit independently before provider I/O')
        return yield* sql.withTransaction(effect)
      }).pipe(Effect.mapError(failed))

    const load = (
      requestIds: readonly string[],
      verifiedByRequestId?: ReadonlyMap<string, JevEvaluationRequest>,
      skipStagedCheckpointQuery = false,
    ) =>
      Effect.gen(function* () {
        const ids = [...new Set(requestIds)]
        const journals = new Map<string, LockedJournal>()
        if (!Arr.isArrayNonEmpty(ids)) return journals
        const pinnedByRequestId = new Map<string, VerifiedEvaluationRequestTuple>()
        const pinnedEntries: { readonly request_id: string; readonly tuple_version: string }[] = []
        for (const id of ids) {
          const cached = getVerifiedRequestTuple(sql, id, servingPolicy)
          if (
            cached !== undefined &&
            isPreparedJevEvaluationRequestObject(cached.request, servingPolicy) &&
            cached.request.requestId === id
          ) {
            pinnedByRequestId.set(id, cached)
            pinnedEntries.push({ request_id: id, tuple_version: cached.tupleVersion })
          }
        }
        const LockedRequestRow = Schema.Struct({
          request_id: Sha256Schema,
          tuple_version: Schema.String,
          payload: Schema.NullOr(Schema.Unknown),
          tuple_matched: Schema.Boolean,
          public_table: Schema.Boolean,
        })
        const requests = yield* Schema.decodeUnknownEffect(
          Schema.Array(LockedRequestRow),
          strictParseOptions,
        )(
          pinnedEntries.length === 0
            ? yield* sql`SELECT request.request_id,
              (request.tableoid::text || ':' || pg_relation_filenode(request.tableoid)::text || ':' || request.ctid::text || ':' || request.xmin::text || ':' || request.cmin::text) AS tuple_version,
              request.payload,
              false AS tuple_matched,
              to_regclass('pg_temp.jev_evaluation_requests') IS NULL AS public_table
            FROM jev_evaluation_requests AS request
            WHERE request.request_id IN ${sql.in(ids)}
            ORDER BY request.request_id COLLATE "C" FOR UPDATE`
            : yield* sql`SELECT request.request_id,
              (request.tableoid::text || ':' || pg_relation_filenode(request.tableoid)::text || ':' || request.ctid::text || ':' || request.xmin::text || ':' || request.cmin::text) AS tuple_version,
              CASE
                WHEN pinned.tuple_version IS NOT NULL
                  AND to_regclass('pg_temp.jev_evaluation_requests') IS NULL
                  AND (request.tableoid::text || ':' || pg_relation_filenode(request.tableoid)::text || ':' || request.ctid::text || ':' || request.xmin::text || ':' || request.cmin::text) = pinned.tuple_version
                THEN NULL::jsonb
                ELSE request.payload
              END AS payload,
              (
                pinned.tuple_version IS NOT NULL
                AND to_regclass('pg_temp.jev_evaluation_requests') IS NULL
                AND (request.tableoid::text || ':' || pg_relation_filenode(request.tableoid)::text || ':' || request.ctid::text || ':' || request.xmin::text || ':' || request.cmin::text) = pinned.tuple_version
              ) AS tuple_matched,
              to_regclass('pg_temp.jev_evaluation_requests') IS NULL AS public_table
            FROM jev_evaluation_requests AS request
            LEFT JOIN jsonb_to_recordset(${sql.json(pinnedEntries)}::jsonb)
              AS pinned(request_id text, tuple_version text)
              ON pinned.request_id = request.request_id
            WHERE request.request_id IN ${sql.in(ids)}
            ORDER BY request.request_id COLLATE "C" FOR UPDATE OF request`,
        )
        if (requests.length !== ids.length) return yield* failed('A journal transition request is missing')
        const loadedRequests: JevEvaluationRequest[] = []
        for (const row of requests) {
          let request: JevEvaluationRequest | undefined
          if (row.tuple_matched && row.payload === null) {
            const pinned = pinnedByRequestId.get(row.request_id)
            if (pinned !== undefined && pinned.tupleVersion === row.tuple_version) {
              request = pinned.request
            }
          }
          if (request === undefined) {
            if (row.payload === null) return yield* failed('A journal transition request payload is missing')
            const verified = verifiedByRequestId?.get(row.request_id)
            if (
              verified !== undefined &&
              isPreparedJevEvaluationRequestObject(verified, servingPolicy) &&
              verified.requestId === row.request_id
            ) {
              const payloadHash = canonicalHashV1Result(row.payload)
              const verifiedHash = canonicalHashV1Result(verified)
              if (
                Result.isSuccess(payloadHash) &&
                Result.isSuccess(verifiedHash) &&
                payloadHash.success === verifiedHash.success
              ) {
                request = verified
              }
            }
            if (request === undefined) {
              request = yield* Effect.fromResult(decodeJevEvaluationRequest(row.payload, servingPolicy))
            }
            if (request.requestId !== row.request_id) return yield* failed('A journal request differs from its row key')
            if (row.public_table && isPreparedJevEvaluationRequestObject(request, servingPolicy)) {
              setVerifiedRequestTuple(
                sql,
                {
                  requestId: row.request_id,
                  tupleVersion: row.tuple_version,
                  request,
                },
                servingPolicy,
              )
            }
          }
          loadedRequests.push(request)
        }
        if (
          skipStagedCheckpointQuery &&
          loadedRequests.every((request) => usesXenonJevSystemOneFilter(request.request.protocol))
        ) {
          const emptyCheckpoint: StagedCheckpoint = { claims: [], terminals: [], skips: [] }
          for (const request of loadedRequests) {
            journals.set(request.requestId, { request, checkpoint: emptyCheckpoint })
          }
          return journals
        }
        // A separate statement starts its snapshot after the full request lock set has been acquired.
        const rows = yield* Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({
              request_id: Sha256Schema,
              claims: Schema.Unknown,
              terminals: Schema.Unknown,
              skips: Schema.Unknown,
            }),
          ),
          strictParseOptions,
        )(
          yield* sql`SELECT request_id,
          COALESCE((SELECT jsonb_agg(payload ORDER BY stage COLLATE "C")
            FROM jev_staged_dispatch_claims WHERE request_id=request.request_id), '[]'::jsonb) AS claims,
          COALESCE((SELECT jsonb_agg(payload ORDER BY stage COLLATE "C")
            FROM jev_staged_terminal_receipts WHERE request_id=request.request_id), '[]'::jsonb) AS terminals,
          COALESCE((SELECT jsonb_agg(payload ORDER BY stage COLLATE "C")
            FROM jev_staged_skip_receipts WHERE request_id=request.request_id), '[]'::jsonb) AS skips
          FROM jev_evaluation_requests request WHERE request_id IN ${sql.in(ids)}`,
        )
        const checkpoints = new Map(rows.map(({ request_id, ...checkpoint }) => [request_id, checkpoint]))
        for (const request of loadedRequests) {
          const checkpoint = yield* Effect.fromResult(
            decodeStagedCheckpointForRequest(request, checkpoints.get(request.requestId), chartStages),
          )
          journals.set(request.requestId, { request, checkpoint })
        }
        return journals
      })

    const saveTerminals = (terminals: readonly StagedTerminalReceipt[]) =>
      Effect.gen(function* () {
        if (terminals.length === 0) return
        const payload = sql.json(
          terminals.map((terminal) => ({
            request_id: terminal.requestId,
            stage: terminal.stage,
            claim_hash: terminal.claimHash,
            terminal_hash: terminal.terminalHash,
            payload: terminal,
          })),
        )
        yield* Schema.decodeUnknownEffect(
          Matches,
          strictParseOptions,
        )(
          yield* sql`WITH expected AS (
          SELECT request_id, stage, claim_hash, terminal_hash, payload
          FROM jsonb_to_recordset(${payload}::jsonb)
            AS expected(request_id text, stage text, claim_hash text, terminal_hash text, payload jsonb)
        ), inserted AS (
          INSERT INTO jev_staged_terminal_receipts (request_id, stage, claim_hash, terminal_hash, payload)
          SELECT request_id, stage, claim_hash, terminal_hash, payload FROM expected
          ORDER BY request_id COLLATE "C", stage COLLATE "C" ON CONFLICT (request_id, stage) DO NOTHING
          RETURNING request_id, stage
        )
        SELECT NOT EXISTS (
          SELECT 1 FROM expected
          LEFT JOIN inserted USING (request_id, stage)
          LEFT JOIN jev_staged_terminal_receipts stored USING (request_id, stage)
          WHERE inserted.request_id IS NULL AND stored.payload IS DISTINCT FROM expected.payload
        ) AS matches`,
        )
      })

    const saveHandoffs = (handoffs: readonly EntryHandoff[]) =>
      Effect.gen(function* () {
        const allowed = new Set<string>()
        if (handoffs.length === 0) return allowed
        const payload = sql.json(
          handoffs.map((handoff) => ({
            request_id: handoff.requestId,
            handoff_hash: handoff.handoffHash,
            payload: handoff,
          })),
        )
        const states = yield* Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({
              request_id: Sha256Schema,
              matches: Schema.Literal(true),
              resolved: Schema.Boolean,
              inserted: Schema.Boolean,
            }),
          ),
          strictParseOptions,
        )(
          yield* sql`WITH expected AS (
          SELECT request_id, handoff_hash, payload
          FROM jsonb_to_recordset(${payload}::jsonb)
            AS expected(request_id text, handoff_hash text, payload jsonb)
        ), inserted AS (
          INSERT INTO jev_inference_handoffs (request_id, handoff_hash, payload)
          SELECT request_id, handoff_hash, payload FROM expected
          ORDER BY request_id COLLATE "C" ON CONFLICT (request_id) DO NOTHING
          RETURNING request_id
        )
        SELECT expected.request_id,
          CASE WHEN inserted.request_id IS NOT NULL THEN true
            ELSE (
              stored.handoff_hash = expected.handoff_hash
              AND stored.payload = expected.payload
              AND (
                expected.payload->>'schemaVersion' <> 'bayn.entry-handoff.v6'
                OR (
                  NOT EXISTS (SELECT 1 FROM jev_staged_dispatch_claims WHERE request_id = expected.request_id)
                  AND NOT EXISTS (SELECT 1 FROM jev_staged_terminal_receipts WHERE request_id = expected.request_id)
                  AND NOT EXISTS (SELECT 1 FROM jev_staged_skip_receipts WHERE request_id = expected.request_id)
                )
              )
            )
          END AS matches,
          resolution.request_id IS NOT NULL AS resolved,
          inserted.request_id IS NOT NULL AS inserted
        FROM expected
        LEFT JOIN inserted USING (request_id)
        LEFT JOIN jev_inference_handoffs stored USING (request_id)
        LEFT JOIN jev_evaluation_resolutions resolution USING (request_id)`,
        )
        if (states.length !== handoffs.length) return yield* failed('Stored handoff set differs from the transition')
        for (const state of states) if (!state.resolved && state.inserted) allowed.add(state.request_id)
        return allowed
      })

    const transition = (inputs: readonly EntryStageTransition[]) =>
      Effect.gen(function* () {
        const byId = new Map(inputs.map((input) => [transitionId(input), input]))
        if (byId.size !== inputs.length) return yield* failed('A transition group repeats a request')
        const verifiedByRequestId = new Map<string, JevEvaluationRequest>()
        for (const input of inputs) {
          const verified = readTransitionVerifiedRequest(input)
          if (verified !== undefined) verifiedByRequestId.set(transitionId(input), verified)
        }
        const allSingleStageV6Handoffs =
          inputs.length > 0 &&
          inputs.every(
            (input) =>
              input.terminal === null &&
              input.successor.kind === 'HANDOFF' &&
              input.successor.handoff.schemaVersion === 'bayn.entry-handoff.v6',
          )
        const journals = yield* load([...byId.keys()], verifiedByRequestId, allSingleStageV6Handoffs)
        const terminals: StagedTerminalReceipt[] = []
        const handoffs: EntryHandoff[] = []
        for (const [requestId, { request, checkpoint: original }] of journals) {
          const input = byId.get(requestId)
          if (input === undefined) return yield* failed('Locked journal differs from the transition group')
          const { terminal, successor } = input
          let checkpoint = original
          if (terminal !== null) {
            checkpoint = yield* Effect.fromResult(
              decodeStagedCheckpointForRequest(
                request,
                {
                  ...original,
                  terminals: [...original.terminals.filter((row) => row.stage !== terminal.stage), terminal],
                },
                chartStages,
              ),
            )
            terminals.push(terminal)
          }
          if (successor.kind === 'HANDOFF') {
            const handoff = yield* Effect.fromResult(
              decodeEntryHandoff(
                {
                  requestId,
                  input: request.request,
                  observedAt: request.observedAt,
                  expiresAt: request.expiresAt,
                  ...(servingPolicy === undefined ? {} : { servingPolicy }),
                },
                successor.handoff,
              ),
            )
            yield* Effect.fromResult(verifyStagedCheckpointHandoff(checkpoint, handoff))
            handoffs.push(handoff)
          }
        }
        yield* saveTerminals(terminals)
        const allowed = yield* saveHandoffs(handoffs)
        return [...journals.keys()].map((requestId) => ({ requestId, dispatchAllowed: allowed.has(requestId) }))
      })

    return {
      recordVisualClaims: (inputs: readonly StagedDispatchClaim[]) =>
        commit(
          Effect.forEach(
            inputs.toSorted((left, right) => compareCodePoint(left.requestId, right.requestId)),
            (input) =>
              Effect.gen(function* () {
                const loaded = (yield* load([input.requestId])).get(input.requestId)
                if (loaded === undefined) return yield* failed('A visual claim request is missing')
                const result = yield* recordEntryVisualClaim(sql, input, loaded, servingPolicy)
                return { requestId: input.requestId, ...result }
              }),
          ),
        ),
      recordTransitions: (inputs: readonly EntryStageTransition[]) =>
        commit(transition(inputs)).pipe(
          Effect.onExit((exit) => {
            if (!Exit.isFailure(exit) || !inputs.some((input) => input.successor.kind === 'HANDOFF')) return Effect.void
            const terminals = inputs.flatMap(({ terminal }) =>
              terminal === null ? [] : [{ terminal, successor: { kind: 'NONE' as const } }],
            )
            return terminals.length === 0 ? Effect.void : commit(transition(terminals)).pipe(Effect.asVoid)
          }),
          withObservedStage('bayn.jev.handoff-journal', {
            dependency: 'postgresql',
            attributes: { 'bayn.jev.transition_count': inputs.length },
          }),
        ),
    } satisfies typeof EntryInferenceJournal.Service
  })

export const makeEntryInferenceJournal = makeEntryInferenceJournalWithOptions()

export const EntryInferenceJournalLive = Layer.effect(EntryInferenceJournal, makeEntryInferenceJournal)
