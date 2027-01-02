import { PgClient } from '@effect/sql-pg'
import { Effect, Option, Result, Schema } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { MutationOperation } from '../../../broker/alpaca-mutations/model'
import type { ExecutionBuild } from '../../../build'
import {
  decideMutationAuthority,
  decideMutationContainment,
  decideFinalSubmitAuthorization,
  decideMutationStart,
  expiredEntryCancellationAdmissionIsCurrent,
  decideMutationStartReplay,
  decideSubmitStartWrite,
  decodeStartInput,
  storeError,
  startStoreOperationFor,
} from '../decisions'
import type {
  ExpiredEntryCancellationAdmission,
  MutationStartInput,
  MutationIntentWrite,
  MutationStoreError,
  ProtectionCloseCommit,
  StartReceipt,
} from '../model'
import {
  decodeAuthoritySnapshot,
  decodeExpiredEntryCancellationFacts,
  decodeIntentId,
  decodeIntentIds,
  decodeIntentSnapshot,
  decodeUnresolved,
} from '../rows'
import {
  Sha256Schema as Sha256,
  StrictNonEmptyStringSchema as NonEmptyString,
  UtcInstantSchema as UtcInstant,
  strictParseOptions,
} from '../../../schemas'
import { SubmitOrderBodyIntentSchema, type MutationEventPostgres, type SubmitOrderBodyIntent } from './events'
import { fromDecision } from './shared'
import type { WriterFenceError, WriterFenceService } from '../../writer-fence'
import { WriterFence } from '../../writer-fence'
import {
  readProtectionSubmit,
  withDeferredProtectionReleaseProofAdmission,
  type ProtectionReleasePolicyOptions,
} from '../../../db/protection-release'

export interface MutationStartPostgres {
  readonly authorizeSubmit: (
    intentId: string,
    closeOnly?: boolean,
  ) => Effect.Effect<void, MutationStoreError | SqlError>
  readonly acquireSubmitLease: (
    intentId: string,
    accountId: string,
    leaseExpiresAt: string,
  ) => Effect.Effect<void, MutationStoreError | SqlError>
  readonly readSubmitLease: (intentId: string) => Effect.Effect<string | undefined, MutationStoreError | SqlError>
  readonly begin: (
    operation: MutationOperation,
    intentId: string,
    requestHash: string,
    consistencyDelayMs: number,
    occurredAt: string,
    brokerOrderId?: string,
    closeOnly?: boolean,
    expiredEntryCancellation?: ExpiredEntryCancellationAdmission,
    protectionClose?: ProtectionCloseCommit,
    submitLeaseExpiresAt?: string,
  ) => Effect.Effect<StartReceipt, MutationStoreError | SqlError | WriterFenceError>
}

const SubmitLeaseInputSchema = Schema.Struct({
  intentId: Sha256,
  accountId: NonEmptyString,
  leaseExpiresAt: UtcInstant,
})
const decodeSubmitLeaseInput = Schema.decodeUnknownResult(SubmitLeaseInputSchema, strictParseOptions)
const SubmitLeaseRowSchema = Schema.Array(Schema.Struct({ lease_expires_at: UtcInstant })).check(Schema.isMaxLength(1))
const decodeSubmitLeaseRows = Schema.decodeUnknownResult(SubmitLeaseRowSchema, strictParseOptions)

export const makeMutationStartPostgres = (
  sql: PgClient.PgClient,
  fence: WriterFenceService,
  events: MutationEventPostgres,
  executionBuild?: ExecutionBuild,
  protectionReleaseOptions?: ProtectionReleasePolicyOptions,
): MutationStartPostgres => {
  // All events for a mutation belong to one intent. Discard terminal intents before ranking
  // their history, but apply the outcome predicate only to the newest event of each mutation.
  const otherUnresolved = (intentId: string) => sql`
      EXISTS (
        SELECT 1
        FROM (
          SELECT DISTINCT ON (events.mutation_id)
            events.operation,
            events.event_type
          FROM mutation_events AS events
          JOIN intents ON intents.intent_id = events.intent_id
          WHERE intents.intent_id <> ${intentId} AND intents.state <> 'TERMINAL'
          ORDER BY events.mutation_id, events.sequence DESC
        ) AS latest
        WHERE (
            latest.event_type IN (
              'SUBMIT_STARTED',
              'SUBMIT_UNKNOWN',
              'RECOVERY_NOT_FOUND',
              'RECOVERY_UNKNOWN',
              'CANCEL_STARTED',
              'CANCEL_ACCEPTED',
              'CANCEL_UNKNOWN'
            )
            OR (
              latest.operation = 'CANCEL'
              AND latest.event_type = 'RECOVERY_FOUND'
            )
          )
      )
    `

  const readAuthorityBinding = (operation: MutationOperation, closeOnly = false, admissionIntentId?: string) =>
    sql<{
      effective: string
      generation_hash: string
      generation_account_id: string | null
      generation_maximum: string | null
      kill_state: string
      reason: string | null
      maximum: string
      unresolved: boolean
    }>`
      SELECT
        authority.maximum,
        authority.effective,
        authority.kill_state,
        authority.reason,
        authority.generation_hash,
        generation.maximum AS generation_maximum,
        generation.account_id AS generation_account_id,
        ${admissionIntentId === undefined ? sql`false` : otherUnresolved(admissionIntentId)} AS unresolved
      FROM authority_state AS authority
      LEFT JOIN authority_generations AS generation
        ON generation.generation_hash = authority.generation_hash
      WHERE authority.singleton
      FOR UPDATE OF authority
    `.pipe(
      Effect.flatMap((rows) =>
        fromDecision(() =>
          Result.flatMap(
            decodeAuthoritySnapshot(
              operation,
              rows.map(({ unresolved: _unresolved, ...authority }) => authority),
            ),
            (authority) => decideMutationAuthority(operation, authority, closeOnly),
          ),
        ).pipe(
          Effect.tap(() =>
            admissionIntentId === undefined
              ? Effect.void
              : fromDecision(() =>
                  Result.flatMap(
                    decodeUnresolved(rows.map(({ unresolved }) => ({ unresolved }))),
                    decideMutationContainment,
                  ),
                ),
          ),
        ),
      ),
    )

  const readIntent = (operation: MutationOperation, intentId: string, includeOrderBody = false) =>
    sql<Record<string, unknown>>`
      SELECT
        intent.account_id,
        intent.authority_generation_hash,
        intent.policy_hash,
        intent.side,
        intent.state,
        intent.strategy_name,
        ${
          includeOrderBody
            ? sql`
        intent.client_order_id,
        intent.symbol,
        intent.order_type,
        intent.time_in_force,
        intent.quantity_atoms::text AS quantity_atoms,
        intent.notional_limit_micros::text AS notional_limit_micros,
        intent.limit_price_micros::text AS limit_price_micros,
        intent.protection,`
            : sql``
        }
        generation.account_id AS generation_account_id,
        generation.maximum AS generation_maximum,
        generation.risk_policy_hash AS generation_risk_policy_hash,
        generation.strategy_name AS generation_strategy_name,
        to_char(intent.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at
      FROM intents AS intent
      LEFT JOIN authority_generations AS generation
        ON generation.generation_hash = intent.authority_generation_hash
      WHERE intent.intent_id = ${intentId}
      FOR UPDATE OF intent
    `.pipe(
      Effect.flatMap((rows) =>
        fromDecision(() =>
          decodeIntentSnapshot(
            operation,
            rows.map((row) => ({
              account_id: row['account_id'],
              authority_generation_hash: row['authority_generation_hash'],
              generation_account_id: row['generation_account_id'],
              generation_maximum: row['generation_maximum'],
              generation_risk_policy_hash: row['generation_risk_policy_hash'],
              generation_strategy_name: row['generation_strategy_name'],
              policy_hash: row['policy_hash'],
              side: row['side'],
              state: row['state'],
              strategy_name: row['strategy_name'],
              updated_at: row['updated_at'],
            })),
          ),
        ).pipe(
          Effect.flatMap((intent) => {
            if (!includeOrderBody || intent === undefined)
              return Effect.succeed({ intent, orderBody: undefined as SubmitOrderBodyIntent | undefined })
            const row = rows[0]
            return Schema.decodeUnknownEffect(SubmitOrderBodyIntentSchema)({
              client_order_id: row?.['client_order_id'],
              symbol: row?.['symbol'],
              side: row?.['side'],
              order_type: row?.['order_type'],
              time_in_force: row?.['time_in_force'],
              quantity_atoms: row?.['quantity_atoms'],
              notional_limit_micros: row?.['notional_limit_micros'],
              limit_price_micros: row?.['limit_price_micros'],
              protection: row?.['protection'],
            }).pipe(
              Effect.mapError((cause) =>
                storeError({
                  operation: startStoreOperationFor(operation),
                  failure: 'decode',
                  message: 'submit evidence intent is invalid',
                  cause,
                }),
              ),
              Effect.map((orderBody) => ({ intent, orderBody: orderBody as SubmitOrderBodyIntent | undefined })),
            )
          }),
        ),
      ),
    )

  const transitionSubmitStart = (input: MutationStartInput, write: MutationIntentWrite) =>
    sql<{ intent_id: string }>`
      UPDATE intents
      SET state = ${write.to}, state_version = state_version + 1, updated_at = ${input.occurredAt}
      WHERE intent_id = ${input.intentId} AND state = ${write.from}
      RETURNING intent_id
    `.pipe(
      Effect.flatMap((rows) =>
        fromDecision(() =>
          Result.flatMap(
            decodeIntentIds('begin-submit', 'submit transition result failed decoding', rows),
            decideSubmitStartWrite,
          ),
        ),
      ),
    )

  const validateExpiredEntryCancellation = (input: MutationStartInput) =>
    Effect.gen(function* () {
      const admission = input.expiredEntryCancellation
      if (admission === undefined) return
      // The authority and intent row locks are already held. Sample this intent account's commit clock
      // only after those waits: live accounts use wall time and isolated replay accounts include measured
      // work. Caller time and PostgreSQL transaction-start time cannot admit a stale lookup.
      const rows = yield* sql`
        SELECT intent.account_id,
          authority.generation_hash AS authority_generation_hash,
          authority.version::text AS authority_version,
          authority.maximum, authority.effective, authority.kill_state, authority.reason,
          intent.intent_id, intent.authority_generation_hash AS intent_authority_generation_hash,
          intent.client_order_id, intent.side, ${input.brokerOrderId}::text AS broker_order_id,
          intent.protection->>'_tag' AS protection_tag,
          to_char(execution_account_commit_now(intent.account_id) AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS admitted_at
        FROM authority_state AS authority
        JOIN intents AS intent ON intent.intent_id = ${input.intentId}
        WHERE authority.singleton
      `
      const facts = yield* fromDecision(() => decodeExpiredEntryCancellationFacts(rows))
      if (!expiredEntryCancellationAdmissionIsCurrent(admission, facts))
        return yield* storeError({
          operation: 'begin-cancel',
          failure: 'authority',
          message: 'expired entry cancellation no longer matches its observed authority, parent or freshness boundary',
        })
    })

  const beginTransaction = (
    operation: MutationOperation,
    input: MutationStartInput,
    protectionClose?: ProtectionCloseCommit,
  ) =>
    Effect.gen(function* () {
      const existing = yield* events.readLatest(input.intentId, operation)
      const replay = yield* fromDecision(() => decideMutationStartReplay(operation, input, existing))
      if (replay._tag === 'ReplayMutation') return replay.receipt

      // The writer lease already excludes other mutation writers. Read containment in the authority-lock query
      // instead of paying another roundtrip inside the approval lifetime; both decisions retain their validation.
      const authority = yield* readAuthorityBinding(
        operation,
        input.closeOnly === true,
        operation === MutationOperation.Submit ? input.intentId : undefined,
      )
      if (protectionClose !== undefined && (operation !== MutationOperation.Submit || input.closeOnly !== true))
        return yield* storeError({
          operation: startStoreOperationFor(operation),
          failure: 'authority',
          message: 'a protection release can only bind a close submission',
        })
      const runStartBody = Effect.gen(function* () {
        if (protectionClose !== undefined) {
          yield* protectionClose.bind
        }
        const { intent, orderBody } = yield* readIntent(
          operation,
          input.intentId,
          operation === MutationOperation.Submit,
        )
        const submitted =
          operation === MutationOperation.Cancel
            ? yield* events.readLatest(input.intentId, MutationOperation.Submit)
            : undefined
        const decision = yield* fromDecision(() => decideMutationStart(operation, input, authority, intent, submitted))
        if (input.expiredEntryCancellation !== undefined) {
          if (operation !== MutationOperation.Cancel)
            return yield* storeError({
              operation: startStoreOperationFor(operation),
              failure: 'invariant',
              message: 'expired entry cancellation admission cannot authorize submission',
            })
          yield* validateExpiredEntryCancellation(input)
        }
        if (input.protectionProofId !== undefined) {
          const proof =
            operation === MutationOperation.Submit && input.closeOnly === true && protectionClose !== undefined
              ? yield* readProtectionSubmit(
                  input.intentId,
                  input.protectionProofId,
                  'admission',
                  protectionClose.submitExpiresAt,
                  protectionReleaseOptions,
                ).pipe(
                  Effect.provideService(PgClient.PgClient, sql),
                  Effect.provideService(WriterFence, fence),
                  Effect.mapError((cause) =>
                    storeError({
                      operation: 'begin-submit',
                      failure: 'authority',
                      message: 'could not verify the protected close admission',
                      cause,
                    }),
                  ),
                )
              : undefined
          if (proof === undefined)
            return yield* storeError({
              operation: startStoreOperationFor(operation),
              failure: 'authority',
              message: 'current protection release cannot authorize this close admission',
            })
        }
        yield* events.appendEvent(
          startStoreOperationFor(operation),
          decision.event,
          operation === MutationOperation.Submit,
          decision.executionBuildAttribution,
          operation === MutationOperation.Submit ? orderBody : undefined,
        )
        if (decision.intentTransition !== undefined) yield* transitionSubmitStart(input, decision.intentTransition)
        if (operation === MutationOperation.Submit && input.submitLeaseExpiresAt !== undefined) {
          yield* upsertSubmitLease(input.intentId, authority.accountId, input.submitLeaseExpiresAt)
        }
        return { event: decision.event, started: true } satisfies StartReceipt
      })
      return yield* protectionClose !== undefined
        ? withDeferredProtectionReleaseProofAdmission(protectionClose.proofId, runStartBody).pipe(
            Effect.provideService(PgClient.PgClient, sql),
          )
        : runStartBody
    })

  const upsertSubmitLease = (intentId: string, accountId: string, leaseExpiresAt: string) =>
    sql`
      INSERT INTO public.intent_submit_leases (intent_id, account_id, lease_expires_at)
      VALUES (${intentId}, ${accountId}, ${leaseExpiresAt}::timestamptz)
      ON CONFLICT (intent_id) DO UPDATE
        SET account_id = EXCLUDED.account_id,
            lease_expires_at = EXCLUDED.lease_expires_at
    `.pipe(Effect.asVoid)

  const acquireSubmitLease = (intentId: string, accountId: string, leaseExpiresAt: string) =>
    fromDecision(() =>
      Result.mapError(decodeSubmitLeaseInput({ intentId, accountId, leaseExpiresAt }), (cause) =>
        storeError({
          operation: 'begin-submit',
          failure: 'decode',
          message: 'submit lease input is invalid',
          cause,
        }),
      ),
    ).pipe(Effect.flatMap((decoded) => upsertSubmitLease(decoded.intentId, decoded.accountId, decoded.leaseExpiresAt)))

  const readSubmitLease = (intentId: string) =>
    fromDecision(() => decodeIntentId(intentId)).pipe(
      Effect.flatMap((decodedIntentId) =>
        sql`
          SELECT to_char(lease_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS lease_expires_at
          FROM public.intent_submit_leases
          WHERE intent_id = ${decodedIntentId}
        `.pipe(
          Effect.flatMap((rows) =>
            fromDecision(() =>
              Result.map(
                Result.mapError(decodeSubmitLeaseRows(rows), (cause) =>
                  storeError({
                    operation: 'read',
                    failure: 'decode',
                    message: 'submit lease row failed decoding',
                    cause,
                  }),
                ),
                (decoded) => decoded[0]?.lease_expires_at,
              ),
            ),
          ),
        ),
      ),
    )

  const begin = (
    operation: MutationOperation,
    intentId: string,
    requestHash: string,
    consistencyDelayMs: number,
    occurredAt: string,
    brokerOrderId?: string,
    closeOnly?: boolean,
    expiredEntryCancellation?: ExpiredEntryCancellationAdmission,
    protectionClose?: ProtectionCloseCommit,
    submitLeaseExpiresAt?: string,
  ) =>
    fromDecision(() =>
      decodeStartInput(operation, {
        intentId,
        requestHash,
        consistencyDelayMs,
        occurredAt,
        ...(brokerOrderId === undefined ? {} : { brokerOrderId }),
        ...(closeOnly === true ? { closeOnly: true as const } : {}),
        ...(expiredEntryCancellation === undefined ? {} : { expiredEntryCancellation }),
        ...(protectionClose === undefined ? {} : { protectionProofId: protectionClose.proofId }),
        ...(submitLeaseExpiresAt === undefined ? {} : { submitLeaseExpiresAt }),
        ...(executionBuild === undefined ? {} : { executionBuild }),
      }),
    ).pipe(
      Effect.flatMap((input) =>
        Effect.gen(function* () {
          if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
            return yield* storeError({
              operation: startStoreOperationFor(operation),
              failure: 'invariant',
              message: 'mutation admission must commit independently before broker routing',
            })
          return yield* fence.transaction(beginTransaction(operation, input, protectionClose))
        }),
      ),
    )

  const authorizeSubmit = (intentId: string, closeOnly = false) =>
    Effect.gen(function* () {
      const authority = yield* readAuthorityBinding(MutationOperation.Submit, closeOnly)
      const { intent } = yield* readIntent(MutationOperation.Submit, intentId)
      yield* fromDecision(() => decideFinalSubmitAuthorization({ authority, intent }))
    })

  return { authorizeSubmit, acquireSubmitLease, readSubmitLease, begin }
}
