import type { PgClient } from '@effect/sql-pg'
import { Effect } from 'effect'
import type { CycleDecisionDocument } from '../shadow-decision-contract'

export const recordDecisionSources = (sql: PgClient.PgClient, document: CycleDecisionDocument) =>
  Effect.gen(function* () {
    if (document.mode !== 'PAPER' || document.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7')
      throw new Error('missing Jev evidence')
    const { observation, batchPlan, batchResult } = document.strategyDecision.evidence
    yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, maximum, authority_version, activated_at)
      SELECT ${batchPlan.authorityGenerationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', coalesce(max(authority_version),0)+1, ${observation.observedAt}::timestamptz FROM authority_generations
      ON CONFLICT (generation_hash) DO NOTHING`
    yield* sql`INSERT INTO intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
      VALUES (${batchPlan.observationHash}, ${batchPlan.cycleId}, ${observation.observedAt}, ${sql.json(observation)})`
    yield* recordDecisionMarketSources(sql, document)
    yield* sql`INSERT INTO jev_batch_plans (batch_id, cycle_id, authority_generation_hash, observation_hash, payload)
      VALUES (${batchPlan.batchId}, ${batchPlan.cycleId}, ${batchPlan.authorityGenerationHash}, ${batchPlan.observationHash}, ${sql.json(batchPlan)})`
    yield* sql`INSERT INTO jev_batch_results (batch_id, result_hash, payload)
      VALUES (${batchPlan.batchId}, ${batchResult.resultHash}, ${sql.json(batchResult)})`
  })

export const recordDecisionMarketSources = (sql: PgClient.PgClient, document: CycleDecisionDocument) =>
  Effect.gen(function* () {
    for (const binding of [document.bindings.decisionMarketData, document.bindings.executionMarketData]) {
      if (binding?.schemaVersion !== 'bayn.execution-market-data-binding.v3') continue
      const { schemaVersion: _, snapshotSchemaVersion, ...source } = binding
      yield* sql`INSERT INTO streaming_snapshot_references (snapshot_id, schema_version, content_hash, observed_at, manifest)
        VALUES (${source.snapshotId}, 'bayn.streaming-snapshot-reference.v1', ${source.contentHash}, ${source.observedAt},
          ${sql.json({ ...source, schemaVersion: snapshotSchemaVersion })}) ON CONFLICT (snapshot_id) DO NOTHING`
    }
  })
