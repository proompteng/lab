import { createHash } from 'node:crypto'
import { PgClient } from '@effect/sql-pg'
import { Data, Effect, FileSystem, Path, Result, Schema } from 'effect'

import { DecisionDocumentPaths, jsonbText, jsonbValue } from '../db/jsonb-paths'
import { readReconciliationOrders } from '../db/reconciliation/order-history'
import { RecordedEntryFeatureFlagsSchema } from '../feature-flags/catalog'
import { canonicalHashV1Result, canonicalJsonV1Result } from '../hash'
import {
  IsoDateSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '../schemas'
import { JevPurpose } from './portfolio'
import { decodeJevStudyBatchResult, reproduceJevStudyBatchEvidence } from './study-evidence'
import { JevStudyCycleSchema, verifyJevStudyInventory, type JevStudyInventory } from './study-inventory'
import { describeJevStudyBatch, type JevStudyBatchDescription } from './study-opportunities'
import { writeJevStudyOpportunities } from './study-opportunities-postgres'

export class JevStudyExportFailure extends Data.TaggedError('JevStudyExportFailure')<{
  readonly message: string
}> {}

const RowSchema = Schema.Struct({
  batchId: Sha256Schema,
  cycleId: Sha256Schema,
  observationHash: Sha256Schema,
  observation: Schema.Unknown,
  plan: Schema.Unknown,
  result: Schema.NullOr(Schema.Unknown),
  featureFlags: Schema.optionalKey(Schema.NullOr(RecordedEntryFeatureFlagsSchema)),
})

const verifyStudySource = (input: unknown, sessionDate: string, accountId: string) =>
  Result.gen(function* () {
    const row = yield* Schema.decodeUnknownResult(
      RowSchema,
      strictParseOptions,
    )(input).pipe(Result.mapError(() => new JevStudyExportFailure({ message: 'Stored batch row is malformed' })))
    const source = yield* reproduceJevStudyBatchEvidence(
      row.observation,
      row.plan,
      row.featureFlags == null ? undefined : { featureFlags: row.featureFlags },
    ).pipe(Result.mapError(() => new JevStudyExportFailure({ message: `Batch ${row.batchId} does not reproduce` })))
    const { observation, plan } = source
    if (
      observation.schemaVersion !== 'bayn.jev-observation.v1' ||
      observation.cycleId !== row.cycleId ||
      observation.contentHash !== row.observationHash ||
      observation.snapshot.manifest.sessionDate !== sessionDate ||
      observation.portfolio.brokerState.account.accountId !== accountId ||
      plan.batchId !== row.batchId ||
      plan.cycleId !== row.cycleId ||
      plan.observationHash !== row.observationHash
    )
      return yield* Result.fail(new JevStudyExportFailure({ message: 'Batch scope or source identity differs' }))
    const result =
      row.result === null
        ? null
        : yield* decodeJevStudyBatchResult(source, row.result).pipe(
            Result.mapError(() => new JevStudyExportFailure({ message: `Batch ${row.batchId} result is invalid` })),
          )
    const { featureFlags: _rawFeatureFlags, ...baseRow } = row
    const recordedFeatureFlags = source._tag === 'CURRENT' ? source.recordedFeatureFlags : undefined
    return {
      brokerState: observation.portfolio.brokerState,
      row: {
        ...baseRow,
        plan,
        result,
        purpose: observation.portfolio.purpose,
        ...(recordedFeatureFlags === undefined ? {} : { featureFlags: recordedFeatureFlags }),
      },
    }
  })

export const verifyJevStudyExportRow = (input: unknown, sessionDate: string, accountId: string) =>
  Result.map(verifyStudySource(input, sessionDate, accountId), ({ row }) => row)

const maximumCycles = 10_000
const maximumRecordBytes = 16 * 1024 * 1024
const maximumExportBytes = 512 * 1024 * 1024
const maximumOpportunityBytes = 1024 * 1024 * 1024

/** Export every committed batch, including abstentions, exclusions and unfinished inference. */
export const exportJevStudySession = (
  sql: PgClient.PgClient,
  accountId: string,
  sessionDate: string,
  outputPath: string,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ accountId: StrictNonEmptyStringSchema, sessionDate: IsoDateSchema }),
        strictParseOptions,
      )({ accountId, sessionDate })
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      yield* fs.makeDirectory(outputPath, { mode: 0o700 })
      const file = yield* fs.open(paths.join(outputPath, 'batches.ndjson'), { flag: 'wx', mode: 0o600 })
      const opportunityFile = yield* fs.open(paths.join(outputPath, 'opportunities.ndjson'), {
        flag: 'wx',
        mode: 0o600,
      })
      const digest = createHash('sha256')
      const opportunityDigest = createHash('sha256')
      const batches: JevStudyInventory['batches'][number][] = []
      const opportunityBatches: JevStudyBatchDescription[] = []
      let bytes = 0
      let opportunityBytes = 0
      const write = (value: unknown) =>
        Effect.gen(function* () {
          const text = `${yield* Effect.fromResult(canonicalJsonV1Result(value))}\n`
          const encoded = new TextEncoder().encode(text)
          if (encoded.byteLength > maximumRecordBytes || bytes + encoded.byteLength > maximumExportBytes)
            return yield* new JevStudyExportFailure({ message: 'Session export exceeded its retained-data bound' })
          yield* file.writeAll(encoded)
          digest.update(encoded)
          bytes += encoded.byteLength
        })
      const writeOpportunity = (value: unknown) =>
        Effect.gen(function* () {
          const text = `${yield* Effect.fromResult(canonicalJsonV1Result(value))}\n`
          const encoded = new TextEncoder().encode(text)
          if (
            encoded.byteLength > maximumRecordBytes ||
            opportunityBytes + encoded.byteLength > maximumOpportunityBytes
          )
            return yield* new JevStudyExportFailure({ message: 'Opportunity evidence exceeds the bounded export size' })
          yield* opportunityFile.writeAll(encoded)
          opportunityBytes += encoded.byteLength
          opportunityDigest.update(encoded)
        })
      const exported = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`
          yield* sql`SET LOCAL statement_timeout = '5s'`
          // Attest visibility after acquiring the repeatable-read snapshot and round the upper bound up to milliseconds.
          const [cut] = yield* Schema.decodeUnknownEffect(
            Schema.Tuple([Schema.Struct({ asOf: UtcInstantSchema })]),
            strictParseOptions,
          )(
            yield* sql`
              WITH observed AS MATERIALIZED (SELECT clock_timestamp() AS at FROM pg_current_snapshot())
              SELECT to_char((date_trunc('milliseconds', at) +
                CASE WHEN at > date_trunc('milliseconds', at) THEN interval '1 millisecond' ELSE interval '0' END)
                AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "asOf"
              FROM observed
            `,
          )
          const cycles = yield* Schema.decodeUnknownEffect(
            Schema.Array(JevStudyCycleSchema),
            strictParseOptions,
          )(
            yield* sql`
            SELECT cycle_id AS "cycleId", strategy_protocol_hash AS "protocolHash", state,
              decision_hash AS "decisionHash"
            FROM autonomous_cycles
            WHERE account_id = ${scope.accountId} AND execution_session_date = ${scope.sessionDate}::date
              AND strategy_name = 'jev'
            ORDER BY cycle_id COLLATE "C" LIMIT ${maximumCycles + 1}
          `,
          )
          if (cycles.length > maximumCycles)
            return yield* new JevStudyExportFailure({ message: 'Session exceeds the complete cycle inventory bound' })
          const accountBindingHash = yield* Effect.fromResult(
            canonicalHashV1Result({ schemaVersion: 'bayn.jev-study-account.v1', accountId: scope.accountId }),
          )
          yield* write({
            schemaVersion: 'bayn.jev-study-session.v1',
            accountBindingHash,
            sessionDate: scope.sessionDate,
            asOf: cut.asOf,
            cycles,
          })
          let lastBatchId: string | null = null
          let batchCount = 0
          let pendingResultCount = 0
          let entryBatchCount = 0
          for (;;) {
            // Fetch one large observation at a time; never aggregate JSON or materialize the session on the server.
            const rows: readonly Record<string, unknown>[] = yield* sql<Record<string, unknown>>`
              WITH selected AS MATERIALIZED (
                SELECT plan.batch_id FROM jev_batch_plans AS plan
                JOIN autonomous_cycles AS cycle ON cycle.cycle_id = plan.cycle_id
                WHERE cycle.account_id = ${scope.accountId} AND cycle.execution_session_date = ${scope.sessionDate}::date
                  AND cycle.strategy_name = 'jev'
                  AND (${lastBatchId}::text IS NULL OR plan.batch_id COLLATE "C" > ${lastBatchId}::text COLLATE "C")
                ORDER BY plan.batch_id COLLATE "C" LIMIT 1
              )
              SELECT plan.batch_id AS "batchId", plan.cycle_id AS "cycleId", plan.observation_hash AS "observationHash",
                candidate_observation_payload(observation.payload) AS observation, plan.payload AS plan, result.payload AS result,
                CASE
                  WHEN decision.decision_hash IS NOT NULL
                    AND ${jsonbText('decision.document', DecisionDocumentPaths.strategySchemaVersion)} = 'bayn.jev-entry-target.v7'
                    AND coalesce(decision.batch_id, ${jsonbText('decision.document', DecisionDocumentPaths.strategyBatchId)}) = plan.batch_id
                  THEN ${jsonbValue('decision.document', DecisionDocumentPaths.strategyFeatureFlags)}
                  ELSE NULL
                END AS "featureFlags"
              FROM selected
              JOIN jev_batch_plans AS plan USING (batch_id)
              JOIN autonomous_cycles AS cycle ON cycle.cycle_id = plan.cycle_id
              LEFT JOIN autonomous_cycle_shadow_decisions AS decision
                ON decision.cycle_id = cycle.cycle_id AND decision.decision_hash = cycle.decision_hash
              LEFT JOIN intraday_candidate_observations AS observation ON observation.content_hash = plan.observation_hash
              LEFT JOIN jev_batch_results AS result ON result.batch_id = plan.batch_id
            `
            if (rows.length === 0) break
            if (rows.length !== 1)
              return yield* new JevStudyExportFailure({ message: 'Batch paging returned a duplicate row' })
            const { row, brokerState } = yield* Effect.fromResult(
              verifyStudySource(rows[0], scope.sessionDate, scope.accountId),
            )
            // Resolve the signed historical reference inside this same read-only cut. Preserve
            // the compact observation bytes in the export and keep only one batch in memory.
            if (brokerState.settledOrderTail !== undefined) yield* readReconciliationOrders(sql, brokerState)
            if (!cycles.some((cycle) => cycle.cycleId === row.cycleId))
              return yield* new JevStudyExportFailure({ message: 'Batch is outside the retained cycle inventory' })
            if (lastBatchId !== null && row.batchId <= lastBatchId)
              return yield* new JevStudyExportFailure({ message: 'Batch inventory did not advance' })
            yield* write(row)
            opportunityBatches.push(yield* Effect.fromResult(describeJevStudyBatch(row)))
            batches.push({
              batchId: row.batchId,
              cycleId: row.cycleId,
              observationHash: row.observationHash,
              purpose: row.purpose,
              resultHash: row.result?.resultHash ?? null,
            })
            lastBatchId = row.batchId
            batchCount += 1
            if (row.result === null) pendingResultCount += 1
            if (row.purpose === JevPurpose.Entry) entryBatchCount += 1
          }
          return {
            cycles,
            opportunities: yield* writeJevStudyOpportunities(
              sql,
              { ...scope, asOf: cut.asOf },
              cycles,
              opportunityBatches,
              writeOpportunity,
            ),
            receipt: {
              schemaVersion: 'bayn.jev-study-export.v1',
              accountBindingHash,
              sessionDate: scope.sessionDate,
              asOf: cut.asOf,
              cycleCount: cycles.length,
              batchCount,
              entryBatchCount,
              managementBatchCount: batchCount - entryBatchCount,
              pendingResultCount,
              sourceCoverage: 'RECORDED_OBSERVATIONS_ONLY',
              qualification: 'UNQUALIFIED',
              controllerCoverage: 'UNKNOWN',
            } as const,
          }
        }),
      )
      yield* file.sync
      yield* opportunityFile.sync
      const material = { ...exported.receipt, bytes, dataSha256: digest.digest('hex') }
      const report = { ...material, receiptHash: yield* Effect.fromResult(canonicalHashV1Result(material)) }
      const inventory = yield* Effect.fromResult(
        verifyJevStudyInventory({
          schemaVersion: 'bayn.jev-study-inventory.v1',
          receipt: report,
          cycles: exported.cycles,
          batches,
        }),
      )
      const inventoryBytes = new TextEncoder().encode(`${yield* Effect.fromResult(canonicalJsonV1Result(inventory))}\n`)
      if (inventoryBytes.byteLength > maximumRecordBytes)
        return yield* new JevStudyExportFailure({ message: 'Session inventory exceeded its retained-data bound' })
      const inventoryFile = yield* fs.open(paths.join(outputPath, 'inventory.json'), { flag: 'wx', mode: 0o600 })
      yield* inventoryFile.writeAll(inventoryBytes)
      yield* inventoryFile.sync
      const opportunityMaterial = {
        schemaVersion: 'bayn.jev-study-opportunity-export.v2',
        accountBindingHash: report.accountBindingHash,
        sessionDate: report.sessionDate,
        asOf: report.asOf,
        batchReceiptHash: report.receiptHash,
        ...exported.opportunities,
        bytes: opportunityBytes,
        dataSha256: opportunityDigest.digest('hex'),
      }
      const opportunityReceipt = {
        ...opportunityMaterial,
        receiptHash: yield* Effect.fromResult(canonicalHashV1Result(opportunityMaterial)),
      }
      const opportunityReceiptFile = yield* fs.open(paths.join(outputPath, 'opportunities.receipt.json'), {
        flag: 'wx',
        mode: 0o600,
      })
      yield* opportunityReceiptFile.writeAll(
        new TextEncoder().encode(`${yield* Effect.fromResult(canonicalJsonV1Result(opportunityReceipt))}\n`),
      )
      yield* opportunityReceiptFile.sync
      const receiptFile = yield* fs.open(paths.join(outputPath, 'receipt.json'), { flag: 'wx', mode: 0o600 })
      yield* receiptFile.writeAll(new TextEncoder().encode(`${JSON.stringify(report, null, 2)}\n`))
      yield* receiptFile.sync
      return report
    }),
  )
