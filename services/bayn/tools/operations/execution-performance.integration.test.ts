import { describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted, Result } from 'effect'

import { BrokerEnvironment } from '@/src/broker/identity'
import { makeV8PaperExecutionRiskPolicy } from '@/src/execution/risk-policy'
import { canonicalHashV1Result } from '@/src/hash'
import {
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV60OrderFlowIdentity,
  candidateJevProtocolV61Identity,
  decodeJevProtocol,
} from '@/src/jev/protocol'
import { baynTestPostgresUrl } from '@/src/test-environment.test-support'
import { fixtureRuntime } from '@/src/testing/runtime-fixtures'
import { runBenchmarkPg } from '@/tools/operations/execution-performance'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe

const extractSqlFailure = (error: unknown): { code?: string; detail?: string | undefined; message: string } => {
  const queue: unknown[] = [error]
  const seen = new Set<unknown>()
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === null || current === undefined || seen.has(current)) continue
    seen.add(current)
    if (typeof current === 'object') {
      const rec = current as Record<string, unknown>
      if (typeof rec['code'] === 'string' && rec['code'].length === 5) {
        return {
          code: rec['code'],
          detail: typeof rec['detail'] === 'string' ? rec['detail'] : undefined,
          message: typeof rec['message'] === 'string' ? rec['message'] : String(error),
        }
      }
      if (Array.isArray(rec['reasons'])) {
        for (const r of rec['reasons']) queue.push(r)
      }
      if (rec['error'] !== undefined) queue.push(rec['error'])
      if (rec['defect'] !== undefined) queue.push(rec['defect'])
      if (rec['cause'] !== undefined) queue.push(rec['cause'])
    }
  }
  return { message: String(error) }
}

describePostgres('execution-performance PostgreSQL benchmark', () => {
  test('succeeds on full migration 0300 schema with active non-replay v61 authority and keeps v60 fence intact', async () => {
    const postgresUrl = baynTestPostgresUrl!
    const report = await runBenchmarkPg(postgresUrl, 2)

    expect(report.schemaVersion).toBe('bayn.execution-performance-pg-benchmark.v1')
    expect(report.iterations).toBe(2)
    expect(report.distractorRows).toBe(520)
    expect(report.sqlStatements.claimRequest).toBeGreaterThan(0)
    expect(report.sqlStatements.recordOutcomeNormal).toBeGreaterThan(0)
    expect(report.sqlStatements.readPositionHistoryRecoveryPerIter).toBeGreaterThan(0)
    expect(report.readPositionHistoryLatency.count).toBe(2)
    expect(report.readPositionHistoryLatency.p50Ms).not.toBeNull()
    expect(report.explainSummary.executionTimeMs).not.toBeNull()
    expect(report.explainSummary.executionTimeMs!).toBeGreaterThanOrEqual(0)
    expect(report.explainSummary.plan).not.toBeNull()

    const runtime = ManagedRuntime.make(
      PgClient.layer({ url: Redacted.make(postgresUrl), maxConnections: 1 }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    )
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const [migration] = yield* sql<{ readonly latest_id: number }>`
            SELECT max(migration_id)::integer AS latest_id FROM schema_migrations
          `
          expect(migration?.latest_id).toBeGreaterThanOrEqual(300)

          const [active] = yield* sql<{
            readonly account_id: string
            readonly effective: string
            readonly strategy_parameter_schema_version: string
            readonly strategy_behavior_hash: string
          }>`
            SELECT
              generation.account_id,
              state.effective,
              generation.strategy_parameter_schema_version,
              generation.strategy_behavior_hash
            FROM authority_state state
            JOIN authority_generations generation USING (generation_hash)
            WHERE state.singleton
          `
          expect(active).toEqual({
            account_id: 'v61-exit-advice-bench',
            effective: 'PAPER',
            strategy_parameter_schema_version: 'bayn.jev.protocol.v61',
            strategy_behavior_hash: candidateJevProtocolV61Identity.behaviorHash,
          })

          // Confirm migration 0300's superseded-generation fence remains intact for non-replay accounts.
          const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))
          const policy = yield* Effect.fromResult(makeV8PaperExecutionRiskPolicy('v60-fenced-probe', v60.universe))
          const policyHash = yield* Effect.fromResult(canonicalHashV1Result(policy))
          const paramHash = yield* Effect.fromResult(canonicalHashV1Result(v60))
          const fencedInsert = yield* sql`
            INSERT INTO authority_generations(
              generation_hash,schema_version,activation_schema_version,previous_generation_hash,maximum,authority_version,
              activation_source_revision,activation_image_repository,activation_image_digest,
              strategy_name,strategy_behavior_hash,strategy_parameter_hash,strategy_parameter_schema_version,strategy_protocol_hash,
              account_id,broker_identity_schema_version,broker_identity_hash,broker_provider,broker_environment,
              risk_policy_hash,proof_plan_hash,reconciliation_id,reconciliation_content_hash,research_plan_hash,activated_at
            ) VALUES (
              ${'3'.repeat(64)},'bayn.authority-generation-history.v1','bayn.paper-authority-generation.v3',${'2'.repeat(64)},'PAPER',3,
              ${fixtureRuntime.provenance.sourceRevision},${fixtureRuntime.provenance.image.repository},${fixtureRuntime.provenance.image.digest},
              'jev',${candidateJevProtocolV60OrderFlowIdentity.behaviorHash},${paramHash},${v60.schemaVersion},${candidateJevProtocolV60OrderFlowIdentity.protocolHash},
              'v60-fenced-probe','bayn.broker-identity.v2',${'9'.repeat(64)},'alpaca',${BrokerEnvironment.Sandbox},
              ${policyHash},${'8'.repeat(64)},${'e'.repeat(64)},${'4'.repeat(64)},${'7'.repeat(64)},'2026-09-04T14:32:00.000Z'
            )
          `.pipe(Effect.exit)
          expect(fencedInsert._tag).toBe('Failure')
          if (fencedInsert._tag === 'Failure') {
            const failure = extractSqlFailure(fencedInsert.cause)
            expect(failure.code).toBe('55000')
            expect(failure.detail).toBe('BAYN_SUPERSEDED_GENERATION_FENCED')
          }
        }),
      )
    } finally {
      await runtime.dispose()
    }
  })
})
