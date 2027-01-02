import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Option, Result, Schema } from 'effect'

import { executionCloseRecoveryExpiry, isContinuousMarket, regularEquitySessions } from '../market-hours'
import { protectionReleaseCommitDeadlineAt } from '../execution/protection-close-basis'
import { WriterFence } from '../execution/writer-fence'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import { createBoundedLruMap } from '../lru'
import type { DecisionValidationPolicyOptions } from '../shadow-decision-contract'
import { currentUtcInstant } from '../time'
import { verifyJevPortfolioSources } from './jev-position-postgres'
import { ClosureDocumentPaths, jsonbValue } from './jsonb-paths'
import {
  deferProtectionReleaseProofToAdmission,
  deriveProtectionCloseBasis,
  withCurrentProtectionReleaseProof,
} from './protection-release'
import {
  ExecutionCycleClosureStore,
  ExecutionCycleClosureStoreError,
  decodeExecutionCycleClosureResult,
  type ExecutionCycleClosure,
  type ExecutionCycleClosureStoreShape,
} from './execution-cycle-closure'

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Unknown).check(Schema.isMaxLength(1)))

const storeError = (
  operation: ExecutionCycleClosureStoreError['operation'],
  failure: ExecutionCycleClosureStoreError['failure'],
  message: string,
  cause?: unknown,
): ExecutionCycleClosureStoreError => new ExecutionCycleClosureStoreError({ operation, failure, message, cause })

const readStagedByProofId = (
  sql: PgClient.PgClient,
  proofId: string,
  cycleId: string,
  options?: DecisionValidationPolicyOptions,
): Effect.Effect<Option.Option<ExecutionCycleClosure>, ExecutionCycleClosureStoreError> =>
  sql<Record<string, unknown>>`
    SELECT document
    FROM protection_release_close_plans
    WHERE proof_id = ${proofId}
      AND cycle_id = ${cycleId}
      AND system_evidence_source_committed(xmin)
  `.pipe(
    Effect.flatMap((rows) => decodeRows(rows)),
    Effect.flatMap((rows) => {
      const row = rows[0]
      if (row === undefined) return Effect.succeed(Option.none())
      if (typeof row !== 'object' || row === null || !('document' in row)) {
        return Effect.fail(storeError('read', 'decode', 'staged protection close plan row is missing its document'))
      }
      const decoded = decodeExecutionCycleClosureResult(row.document, options)
      return decoded._tag === 'Failure'
        ? Effect.fail(
            storeError('read', 'decode', 'staged protection close plan failed schema validation', decoded.failure),
          )
        : Effect.succeed(Option.some(decoded.success))
    }),
    Effect.mapError((cause) =>
      cause instanceof ExecutionCycleClosureStoreError
        ? cause
        : storeError('read', 'query', 'staged protection close plan read failed', cause),
    ),
  )

const decodeInsertedContentHashRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ content_hash: Schema.NullOr(Schema.String) })).check(Schema.isMaxLength(1)),
)

const decodeInsertedFlagRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ inserted: Schema.Boolean })).check(Schema.isMaxLength(1)),
)

const decodeStagedPlanMetadataRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      contentHash: Schema.NullOr(Schema.String),
      documentDigest: Schema.String,
    }),
  ).check(Schema.isMaxLength(1)),
)

interface VerifiedStagedProtectionClose {
  readonly proofId: string
  readonly cycleId: string
  readonly contentHash: string
  readonly documentDigest: string
}

const readByCycleId = (
  sql: PgClient.PgClient,
  cycleId: string,
  options?: DecisionValidationPolicyOptions,
): Effect.Effect<Option.Option<ExecutionCycleClosure>, ExecutionCycleClosureStoreError> =>
  sql<Record<string, unknown>>`
    SELECT document
    FROM autonomous_cycle_paper_closures
    WHERE cycle_id = ${cycleId}
  `.pipe(
    Effect.flatMap((rows) => decodeRows(rows)),
    Effect.flatMap((rows) => {
      const row = rows[0]
      if (row === undefined) return Effect.succeed(Option.none())
      if (typeof row !== 'object' || row === null || !('document' in row)) {
        return Effect.fail(storeError('read', 'decode', 'execution closure row is missing its document'))
      }
      const decoded = decodeExecutionCycleClosureResult(row.document, options)
      return decoded._tag === 'Failure'
        ? Effect.fail(
            storeError('read', 'decode', 'execution closure document failed schema validation', decoded.failure),
          )
        : Effect.succeed(Option.some(decoded.success))
    }),
    Effect.mapError((cause) =>
      cause instanceof ExecutionCycleClosureStoreError
        ? cause
        : storeError('read', 'query', 'execution closure read failed', cause),
    ),
  )

const readLatestReplanByCycleId = (
  sql: PgClient.PgClient,
  cycleId: string,
  options?: DecisionValidationPolicyOptions,
): Effect.Effect<Option.Option<ExecutionCycleClosure>, ExecutionCycleClosureStoreError> =>
  sql<Record<string, unknown>>`
    SELECT document
    FROM autonomous_cycle_paper_close_replans
    WHERE cycle_id = ${cycleId}
    ORDER BY created_at DESC, content_hash COLLATE "C" DESC
    LIMIT 1
  `.pipe(
    Effect.flatMap((rows) => decodeRows(rows)),
    Effect.flatMap((rows) => {
      const row = rows[0]
      if (row === undefined) return Effect.succeed(Option.none())
      if (typeof row !== 'object' || row === null || !('document' in row)) {
        return Effect.fail(storeError('read-replan', 'decode', 'execution close replan row is missing its document'))
      }
      const decoded = decodeExecutionCycleClosureResult(row.document, options)
      return decoded._tag === 'Failure'
        ? Effect.fail(
            storeError('read-replan', 'decode', 'execution close replan failed schema validation', decoded.failure),
          )
        : Effect.succeed(Option.some(decoded.success))
    }),
    Effect.mapError((cause) =>
      cause instanceof ExecutionCycleClosureStoreError
        ? cause
        : storeError('read-replan', 'query', 'execution close replan read failed', cause),
    ),
  )

const readReplanByHash = (
  sql: PgClient.PgClient,
  cycleId: string,
  contentHash: string,
  options?: DecisionValidationPolicyOptions,
): Effect.Effect<Option.Option<ExecutionCycleClosure>, ExecutionCycleClosureStoreError> =>
  sql<Record<string, unknown>>`
    SELECT document
    FROM autonomous_cycle_paper_close_replans
    WHERE cycle_id = ${cycleId}
      AND content_hash = ${contentHash}
  `.pipe(
    Effect.flatMap((rows) => decodeRows(rows)),
    Effect.flatMap((rows) => {
      const row = rows[0]
      if (row === undefined) return Effect.succeed(Option.none())
      if (typeof row !== 'object' || row === null || !('document' in row)) {
        return Effect.fail(storeError('bind-replan', 'decode', 'execution close replan row is missing its document'))
      }
      const decoded = decodeExecutionCycleClosureResult(row.document, options)
      return decoded._tag === 'Failure'
        ? Effect.fail(
            storeError('bind-replan', 'decode', 'execution close replan failed schema validation', decoded.failure),
          )
        : Effect.succeed(Option.some(decoded.success))
    }),
    Effect.mapError((cause) =>
      cause instanceof ExecutionCycleClosureStoreError
        ? cause
        : storeError('bind-replan', 'query', 'execution close replan read failed', cause),
    ),
  )

export const makeExecutionCycleClosureStoreWithOptions = (storeOptions?: DecisionValidationPolicyOptions) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const fence = yield* WriterFence
    const verifiedStagedPlans = createBoundedLruMap<string, VerifiedStagedProtectionClose>(16)
    const verifyStagedProtectionExit = (closure: ExecutionCycleClosure) =>
      Effect.gen(function* () {
        const target = closure.document.strategyDecision
        const binding = closure.document.bindings
        const planner = closure.document.plannerInput
        const release = planner?.protectionClose
        if (target?.schemaVersion !== 'bayn.jev-exit-target.v5' || planner === undefined || release === undefined) {
          return yield* verifyExit(closure)
        }
        const deferred = yield* deferProtectionReleaseProofToAdmission({
          proofId: release.proofId,
          cycleId: closure.cycleId,
          accountId: binding.accountId,
          entryDecisionHash: closure.entryDecisionHash,
          maximumInputAgeMs: planner.maximumInputAgeMs,
          ...(storeOptions?.servingPolicy === undefined
            ? {}
            : { policyVersionHash: storeOptions.servingPolicy.policyVersionHash }),
        }).pipe(Effect.provideService(PgClient.PgClient, sql))
        if (!deferred) {
          const current = yield* withCurrentProtectionReleaseProof(
            { proofId: release.proofId, accountId: binding.accountId, cycleId: closure.cycleId },
            planner.maximumInputAgeMs,
            (evidence) => {
              const proven = deriveProtectionCloseBasis(release.proofId, evidence)
              return Effect.succeed(
                Result.isSuccess(proven) &&
                  evidence.entryDecisionHash === closure.entryDecisionHash &&
                  canonicalJsonEqualV1(proven.success, release),
              )
            },
            storeOptions,
          ).pipe(Effect.provideService(PgClient.PgClient, sql), Effect.provideService(WriterFence, fence))
          if (current !== true)
            return yield* storeError(
              'bind',
              'invariant',
              'Jev closure requires the current proof of its own cancellation',
            )
        }
        const now = yield* currentUtcInstant
        const commitDeadlineAt = protectionReleaseCommitDeadlineAt(target, release.checkedAt)
        if (
          closure.document.replanGenerationHash !== undefined ||
          now < closure.createdAt ||
          commitDeadlineAt === undefined ||
          now >= commitDeadlineAt
        )
          return yield* storeError(
            'bind',
            'invariant',
            'The initial Jev exit evidence expired before durable commitment',
          )
      })
    const verifyExit = (closure: ExecutionCycleClosure, original?: ExecutionCycleClosure) =>
      Effect.gen(function* () {
        const target = closure.document.strategyDecision
        if (target?.schemaVersion !== 'bayn.jev-exit-target.v5') {
          const originalTarget = original?.document.strategyDecision
          if (original === undefined || originalTarget?.schemaVersion !== 'bayn.jev-exit-target.v5') return
          const session = original.document.executionSession
          const regular =
            session === undefined || isContinuousMarket(session.calendar)
              ? undefined
              : regularEquitySessions(session.calendar).find(({ date }) => date === originalTarget.sessionDate)
          const predecessor = Option.getOrElse(
            yield* readLatestReplanByCycleId(sql, closure.cycleId, storeOptions),
            () => original,
          )
          if (
            target?.schemaVersion !== 'bayn.execution-flat-target.v1' ||
            originalTarget.evidence.portfolio.purpose !== 'MANAGE' ||
            originalTarget.evidence.portfolio.managedSymbol === undefined ||
            regular === undefined ||
            Date.parse(closure.createdAt) < Date.parse(regular.closeAt) - 120_000 ||
            closure.entryDecisionHash !== original.entryDecisionHash ||
            closure.document.replanGenerationHash !== predecessor.contentHash ||
            closure.createdAt <= predecessor.createdAt
          )
            return yield* storeError(
              'bind-replan',
              'invariant',
              'A Jev close replan cannot discard its exit evidence before the ETF flatten window',
            )
          return
        }
        const binding = closure.document.bindings
        const planner = closure.document.plannerInput
        const release = planner?.protectionClose
        if (planner !== undefined && release !== undefined) {
          const current = yield* withCurrentProtectionReleaseProof(
            { proofId: release.proofId, accountId: binding.accountId, cycleId: closure.cycleId },
            planner.maximumInputAgeMs,
            (evidence, trigger) => {
              const proven = deriveProtectionCloseBasis(release.proofId, evidence)
              return Effect.succeed(
                Result.isSuccess(proven) &&
                  evidence.entryDecisionHash === closure.entryDecisionHash &&
                  canonicalJsonEqualV1(proven.success, release) &&
                  canonicalJsonEqualV1(trigger, target),
              )
            },
            storeOptions,
          ).pipe(Effect.provideService(PgClient.PgClient, sql), Effect.provideService(WriterFence, fence))
          if (original !== undefined || current !== true)
            return yield* storeError(
              'bind',
              'invariant',
              'Jev closure requires the current proof of its own cancellation',
            )
        }
        const portfolioReconciliation = target.evidence.portfolio.brokerState.reconciliation
        const dedupeReconciliation =
          original === undefined &&
          binding.reconciliationId === portfolioReconciliation.reconciliationId &&
          binding.planningBrokerStateHash === portfolioReconciliation.expectedHash &&
          binding.planningBrokerStateHash === portfolioReconciliation.observedHash &&
          binding.reconciliationHash === portfolioReconciliation.contentHash &&
          portfolioReconciliation.reconciledAt <= closure.createdAt
        yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ matches: Schema.Literal(true) })]))(
          yield* sql`
      SELECT EXISTS (
        SELECT 1 FROM reconciliations WHERE reconciliation_id = ${binding.reconciliationId}
          AND account_id = ${binding.accountId} AND expected_hash = ${binding.planningBrokerStateHash}
          AND observed_hash = ${binding.planningBrokerStateHash} AND content_hash = ${binding.reconciliationHash}
          AND status = 'EXACT' AND discrepancies = '[]'::jsonb
          AND ${
            dedupeReconciliation
              ? sql`reconciled_at = ${portfolioReconciliation.reconciledAt}::timestamptz`
              : sql`reconciled_at <= ${closure.createdAt}::timestamptz`
          }
      ) AS matches
    `,
        )
        if (original !== undefined) {
          const next = yield* Effect.fromResult(canonicalHashV1Result(target))
          const prior = closure.document.replanGenerationHash
          const latest = yield* readLatestReplanByCycleId(sql, closure.cycleId, storeOptions)
          const predecessor = Option.getOrElse(latest, () => original)
          const previousTarget = predecessor.document.strategyDecision
          const first = yield* Effect.fromResult(canonicalHashV1Result(previousTarget))
          const newLeg =
            first !== next &&
            previousTarget?.schemaVersion === 'bayn.jev-exit-target.v5' &&
            previousTarget.evidence.portfolio.purpose === 'MANAGE' &&
            previousTarget.evidence.portfolio.managedSymbol !== undefined &&
            target.evidence.portfolio.purpose === 'MANAGE' &&
            target.evidence.portfolio.managedSymbol !== undefined &&
            target.evidence.portfolio.managedSymbol !== previousTarget.evidence.portfolio.managedSymbol
          if (newLeg) {
            const now = yield* currentUtcInstant
            const earlierSymbol = previousTarget.symbols[0]
            if (
              now < closure.createdAt ||
              now >= target.commitDeadlineAt ||
              target.evidence.portfolio.brokerState.positions.some(
                (position) => position.symbol === earlierSymbol && BigInt(position.quantityAtoms) !== 0n,
              )
            )
              return yield* storeError(
                'bind-replan',
                'invariant',
                'A new ETF exit requires fresh evidence and a settled preceding leg',
              )
            yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ matches: Schema.Literal(true) })]))(
              yield* sql`SELECT NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(${sql.json(predecessor.document.orderedIntentIds)}) AS prior(id)
              LEFT JOIN intents i ON i.intent_id = prior.id AND i.cycle_id = ${closure.cycleId}
              WHERE i.state IS DISTINCT FROM 'TERMINAL'
            ) AS matches`,
            )
            yield* verifyJevPortfolioSources(
              sql,
              closure.cycleId,
              target.evidence.portfolio,
              storeOptions?.servingPolicy === undefined ? undefined : { servingPolicy: storeOptions.servingPolicy },
            )
          }
          const originalSession = original.document.executionSession
          const regularCloseAt =
            originalSession === undefined || isContinuousMarket(originalSession.calendar)
              ? null
              : (regularEquitySessions(originalSession.calendar).find(
                  ({ date }) => date === originalSession.executionSession.date,
                )?.closeAt ?? null)
          const [recovery] = yield* Schema.decodeUnknownEffect(
            Schema.Tuple([Schema.Struct({ allowed: Schema.Boolean })]),
          )(
            yield* sql`
            SELECT EXISTS (
              SELECT 1 FROM autonomous_cycles WHERE cycle_id = ${closure.cycleId}
                AND LEAST(execution_close_at, ${regularCloseAt}::timestamptz) <= ${closure.createdAt}::timestamptz
            ) AS allowed
          `,
          )
          const recoveryDeadline =
            originalSession === undefined
              ? null
              : executionCloseRecoveryExpiry(originalSession.calendar, closure.createdAt)
          const boundedRecoveryLease =
            recovery.allowed &&
            closure.expiresAt > closure.createdAt &&
            recoveryDeadline !== null &&
            closure.expiresAt <= recoveryDeadline
          if (
            (first !== next && !newLeg) ||
            closure.entryDecisionHash !== original.entryDecisionHash ||
            (closure.expiresAt !== original.expiresAt && !boundedRecoveryLease) ||
            prior !== predecessor.contentHash ||
            closure.createdAt <= predecessor.createdAt
          )
            return yield* storeError(
              'bind-replan',
              'invariant',
              'Jev residual close must preserve its committed trigger and exact predecessor',
            )
          return
        }
        const now = yield* currentUtcInstant
        const commitDeadlineAt =
          release === undefined ? target.commitDeadlineAt : protectionReleaseCommitDeadlineAt(target, release.checkedAt)
        if (
          closure.document.replanGenerationHash !== undefined ||
          now < closure.createdAt ||
          commitDeadlineAt === undefined ||
          now >= commitDeadlineAt
        )
          return yield* storeError(
            'bind',
            'invariant',
            'The initial Jev exit evidence expired before durable commitment',
          )
        yield* verifyJevPortfolioSources(sql, closure.cycleId, target.evidence.portfolio, {
          ...(dedupeReconciliation ? { skipReconciliationCheck: true } : {}),
          ...(storeOptions?.servingPolicy === undefined ? {} : { servingPolicy: storeOptions.servingPolicy }),
        })
      })
    const store: ExecutionCycleClosureStoreShape = {
      readStagedProtectionClose: (proofId, cycleId) => readStagedByProofId(sql, proofId, cycleId, storeOptions),
      stageProtectionClose: (closure) =>
        fence
          .transaction(
            Effect.gen(function* () {
              const release = closure.document.plannerInput?.protectionClose
              if (
                release === undefined ||
                closure.document.strategyDecision?.schemaVersion !== 'bayn.jev-exit-target.v5'
              )
                return undefined
              if (Option.isSome(yield* readByCycleId(sql, closure.cycleId, storeOptions))) return undefined
              yield* verifyExit(closure)
              const [inserted] = yield* sql`
            INSERT INTO protection_release_close_plans(proof_id, cycle_id, document)
            VALUES (${release.proofId}, ${closure.cycleId}, ${sql.json(closure)})
            ON CONFLICT (proof_id) DO NOTHING
            RETURNING true AS inserted
          `.pipe(Effect.flatMap(decodeInsertedFlagRows))
              let matched = inserted?.inserted === true
              if (!matched) {
                const [row] = yield* sql`SELECT document = ${sql.json(closure)} AS matches
              FROM protection_release_close_plans WHERE proof_id = ${release.proofId}`.pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ matches: Schema.Boolean })))),
                )
                matched = row?.matches === true
              }
              if (!matched) return undefined
              const [meta] = yield* sql`
              SELECT content_hash AS "contentHash", document_digest AS "documentDigest"
              FROM protection_release_close_plan_metadata
              WHERE proof_id = ${release.proofId}
                AND cycle_id = ${closure.cycleId}
            `.pipe(Effect.flatMap(decodeStagedPlanMetadataRows))
              return {
                proofId: release.proofId,
                cycleId: closure.cycleId,
                contentHash: meta?.contentHash ?? null,
                documentDigest: meta?.documentDigest,
              }
            }),
          )
          .pipe(
            Effect.map((staged) => {
              if (staged === undefined) return false
              if (staged.documentDigest !== undefined && staged.contentHash === closure.contentHash) {
                verifiedStagedPlans.set(`${staged.proofId}:${staged.cycleId}:${closure.contentHash}`, {
                  proofId: staged.proofId,
                  cycleId: staged.cycleId,
                  contentHash: closure.contentHash,
                  documentDigest: staged.documentDigest,
                })
              }
              return true
            }),
            Effect.mapError((cause) =>
              cause instanceof ExecutionCycleClosureStoreError
                ? cause
                : storeError('bind', 'query', 'protection close plan staging failed', cause),
            ),
          ),
      read: (cycleId) => readByCycleId(sql, cycleId, storeOptions),
      readLatestReplan: (cycleId) => readLatestReplanByCycleId(sql, cycleId, storeOptions),
      containsIntent: (intentId) =>
        sql<{ readonly contains: boolean }>`
        SELECT EXISTS (
          SELECT 1
          FROM intents AS target
          JOIN autonomous_cycle_paper_closures AS closure ON closure.cycle_id = target.cycle_id
          LEFT JOIN execution_cycle_closure_metadata AS cm
            ON cm.cycle_id = closure.cycle_id
          LEFT JOIN LATERAL (
            SELECT ${jsonbValue('closure.document', ClosureDocumentPaths.orderedIntentIds)} AS ordered_intent_ids
            WHERE cm.cycle_id IS NULL
            OFFSET 0
          ) AS fb ON cm.cycle_id IS NULL
          CROSS JOIN LATERAL jsonb_array_elements_text(
            CASE WHEN cm.cycle_id IS NOT NULL THEN cm.ordered_intent_ids ELSE fb.ordered_intent_ids END
          ) AS intent(value)
          WHERE target.intent_id = ${intentId} AND intent.value = target.intent_id
        ) OR EXISTS (
          SELECT 1
          FROM intents AS target
          JOIN autonomous_cycle_paper_close_replans AS replan ON replan.cycle_id = target.cycle_id
          LEFT JOIN execution_cycle_close_replan_metadata AS rm
            ON rm.content_hash = replan.content_hash
          LEFT JOIN LATERAL (
            SELECT ${jsonbValue('replan.document', ClosureDocumentPaths.orderedIntentIds)} AS ordered_intent_ids
            WHERE rm.content_hash IS NULL
            OFFSET 0
          ) AS fb ON rm.content_hash IS NULL
          CROSS JOIN LATERAL jsonb_array_elements_text(
            CASE WHEN rm.content_hash IS NOT NULL THEN rm.ordered_intent_ids ELSE fb.ordered_intent_ids END
          ) AS intent(value)
          WHERE target.intent_id = ${intentId} AND intent.value = target.intent_id
        ) AS contains
      `.pipe(
          Effect.flatMap((rows) => {
            const row = rows[0]
            return row === undefined
              ? Effect.fail(
                  storeError('contains-intent', 'invariant', 'execution closure intent query returned no row'),
                )
              : Effect.succeed(row.contains)
          }),
          Effect.mapError((cause) =>
            cause instanceof ExecutionCycleClosureStoreError
              ? cause
              : storeError('contains-intent', 'query', 'execution closure intent lookup failed', cause),
          ),
        ),
      bindReplan: (closure) =>
        fence
          .transaction(
            Effect.gen(function* () {
              const replay = yield* readReplanByHash(sql, closure.cycleId, closure.contentHash, storeOptions)
              if (Option.isSome(replay)) return replay.value
              const original = yield* readByCycleId(sql, closure.cycleId, storeOptions)
              if (
                closure.document.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5' &&
                Option.isNone(original)
              )
                return yield* storeError(
                  'bind-replan',
                  'invariant',
                  'Jev residual close requires an initial committed exit',
                )
              yield* verifyExit(closure, Option.getOrUndefined(original))
              const [inserted] = yield* sql`
            INSERT INTO autonomous_cycle_paper_close_replans (
              content_hash,
              cycle_id,
              document,
              created_at,
              expires_at
            ) VALUES (
              ${closure.contentHash},
              ${closure.cycleId},
              ${sql.json(closure)},
              ${closure.createdAt},
              ${closure.expiresAt}
            )
            ON CONFLICT (content_hash) DO NOTHING
            RETURNING document->>'contentHash' AS content_hash
          `.pipe(Effect.flatMap(decodeInsertedContentHashRows))
              if (inserted !== undefined) {
                if (inserted.content_hash !== closure.contentHash) {
                  return yield* storeError(
                    'bind-replan',
                    'conflict',
                    'execution close replan identity was reused with different content',
                  )
                }
                return closure
              }
              const stored = yield* readReplanByHash(sql, closure.cycleId, closure.contentHash, storeOptions)
              if (Option.isNone(stored)) {
                return yield* storeError(
                  'bind-replan',
                  'invariant',
                  'execution close replan disappeared after its immutable bind',
                )
              }
              if (stored.value.contentHash !== closure.contentHash) {
                return yield* storeError(
                  'bind-replan',
                  'conflict',
                  'execution close replan identity was reused with different content',
                )
              }
              return stored.value
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              cause instanceof ExecutionCycleClosureStoreError
                ? cause
                : storeError('bind-replan', 'query', 'execution close replan bind failed', cause),
            ),
          ),
      bind: (closure) =>
        fence
          .transaction(
            Effect.gen(function* () {
              const existing = yield* readByCycleId(sql, closure.cycleId, storeOptions)
              if (Option.isSome(existing)) {
                if (existing.value.contentHash !== closure.contentHash)
                  return yield* storeError(
                    'bind',
                    'conflict',
                    'Execution closure already has different immutable content',
                  )
                return existing.value
              }
              const protection = closure.document.plannerInput?.protectionClose
              const staged =
                protection !== undefined &&
                closure.document.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5'
                  ? verifiedStagedPlans.get(`${protection.proofId}:${closure.cycleId}:${closure.contentHash}`)
                  : undefined
              if (staged !== undefined) {
                yield* verifyStagedProtectionExit(closure)
              } else {
                yield* verifyExit(closure)
              }
              const [inserted] = yield* sql`
            INSERT INTO autonomous_cycle_paper_closures (
              cycle_id,
              document,
              created_at,
              expires_at
            ) VALUES (
              ${closure.cycleId},
              ${sql.json(closure)},
              ${closure.createdAt},
              ${closure.expiresAt}
            )
            ON CONFLICT (cycle_id) DO NOTHING
            RETURNING document->>'contentHash' AS content_hash
          `.pipe(Effect.flatMap(decodeInsertedContentHashRows))
              if (inserted !== undefined) {
                if (inserted.content_hash !== closure.contentHash) {
                  return yield* storeError(
                    'bind',
                    'conflict',
                    'execution closure identity was reused with different immutable content',
                  )
                }
                if (protection !== undefined) {
                  yield* sql`SELECT EXISTS(
                  SELECT 1
                  FROM protection_release_close_plans AS plan
                  LEFT JOIN execution_cycle_closure_metadata AS cm
                    ON cm.cycle_id = ${closure.cycleId}
                  LEFT JOIN protection_release_close_plan_metadata AS pm
                    ON pm.proof_id = plan.proof_id
                  LEFT JOIN LATERAL (
                    SELECT plan.document = c.document AS doc_matches
                    FROM autonomous_cycle_paper_closures AS c
                    WHERE (cm.cycle_id IS NULL OR pm.proof_id IS NULL)
                      AND c.cycle_id = ${closure.cycleId}
                    OFFSET 0
                  ) AS fb ON (cm.cycle_id IS NULL OR pm.proof_id IS NULL)
                  WHERE plan.proof_id = ${protection.proofId}
                    AND plan.cycle_id = ${closure.cycleId}
                    AND system_evidence_source_committed(plan.xmin)
                    AND (
                      CASE
                        WHEN cm.cycle_id IS NOT NULL AND pm.proof_id IS NOT NULL THEN
                          pm.content_hash = cm.content_hash
                          AND pm.document_digest = cm.document_digest
                          ${
                            staged === undefined
                              ? sql``
                              : sql`AND pm.content_hash = ${staged.contentHash} AND pm.document_digest = ${staged.documentDigest}`
                          }
                        ELSE ${staged === undefined ? sql`fb.doc_matches` : sql`false`}
                      END
                    )
                ) AS matches`.pipe(
                    Effect.flatMap(
                      Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ matches: Schema.Literal(true) })])),
                    ),
                  )
                }
                return closure
              }
              const stored = yield* readByCycleId(sql, closure.cycleId, storeOptions)
              if (Option.isNone(stored)) {
                return yield* storeError('bind', 'invariant', 'execution closure disappeared after its immutable bind')
              }
              if (stored.value.contentHash !== closure.contentHash) {
                return yield* storeError(
                  'bind',
                  'conflict',
                  'execution closure identity was reused with different immutable content',
                )
              }
              return stored.value
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              cause instanceof ExecutionCycleClosureStoreError
                ? cause
                : storeError('bind', 'query', 'execution closure bind failed', cause),
            ),
          ),
    }
    return store
  })

const makeStore = makeExecutionCycleClosureStoreWithOptions()

export const ExecutionCycleClosureStoreLive = Layer.effect(ExecutionCycleClosureStore, makeStore)
