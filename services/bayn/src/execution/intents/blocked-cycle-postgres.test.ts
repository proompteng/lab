import { describe, expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer } from 'effect'
import { Reactivity } from 'effect/reactivity'
import type { Statement } from 'effect/sql/Statement'

import { makePostgresFixture } from '../../testing/postgres-fixture.test-support'
import { BlockedCycleIntentStore } from './blocked-cycle'
import { BlockedCycleIntentStoreLive } from './blocked-cycle-postgres'

const makeCapturedLayer = (onQuery: (query: string) => ReadonlyArray<Record<string, unknown>>) =>
  BlockedCycleIntentStoreLive.pipe(
    Layer.provide(
      Layer.effect(
        PgClient.PgClient,
        Effect.gen(function* () {
          const client = yield* makePostgresFixture({
            acquirer: Effect.die('Synthetic blocked-cycle SQL must not connect to PostgreSQL'),
            compiler: PgClient.makeCompiler(undefined, false),
            spanAttributes: [],
          })
          return new Proxy(client, {
            apply(target, receiver, args) {
              const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
              const [query] = statement.compile()
              return Effect.succeed(onQuery(query))
            },
          })
        }),
      ),
    ),
    Layer.provide(Reactivity.layer),
  )

describe('blocked-cycle postgres metadata v3 detoast avoidance', () => {
  test('uses projected fields for bound cycles and indexed generation probes for unbound decisions', async () => {
    const queries: string[] = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* BlockedCycleIntentStore
          const term = yield* store.terminalizeUntouchedApproved({
            authorityGenerationHash: 'a'.repeat(64),
            cycleId: 'b'.repeat(64),
            observedAt: '2026-12-30T15:00:00.000Z',
          })
          expect(term).toEqual({
            blockedIntentCount: 0,
            expiredIntentCount: 0,
            terminalIntentCount: 0,
          })
          const settled = yield* store.settleCurrentTerminalGeneration({
            accountId: 'c0111180-21b2-4d7e-aef0-48e7abb9ad6d',
            observedAt: '2026-12-30T15:00:00.000Z',
          })
          expect(settled).toEqual({ _tag: 'NoTerminalGeneration' })
        }).pipe(
          Effect.provide(
            makeCapturedLayer((query) => {
              queries.push(query)
              if (query.includes('WITH bound_cycle AS MATERIALIZED')) {
                return [
                  {
                    blocked_intent_count: 0,
                    expired_intent_count: 0,
                    terminal_intent_count: 0,
                    nonterminal_intent_count: 0,
                  },
                ]
              }
              return [
                {
                  authority_generation_hash: null,
                  preserve_cycle_plan_hash: null,
                  blocked_cycle_count: 0,
                  blocked_intent_count: 0,
                  expired_intent_count: 0,
                  intent_count: 0,
                  terminal_intent_count: 0,
                  nonterminal_intent_count: 0,
                },
              ]
            }),
          ),
        ),
      ),
    )
    expect(queries).toHaveLength(2)
    const [terminalizeSql, settleSql] = queries
    expect(terminalizeSql).toContain('LEFT JOIN execution_shadow_decision_metadata AS meta')
    expect(terminalizeSql).toContain('COALESCE(meta.schema_version,')
    expect(terminalizeSql).toContain('COALESCE(meta.mode,')
    expect(terminalizeSql).toContain('COALESCE(meta.authority_generation_hash,')

    expect(settleSql).toContain('AND meta.authority_generation_hash = generation.generation_hash')
    expect(settleSql).toContain('AND meta.metadata_version >= 3')
    expect(settleSql).toContain('AND COALESCE(meta.target_plan_intent_targets_empty, false)')
    expect(settleSql).toContain('AND meta.bindings_cycle_id = cycle.cycle_id')
    expect(settleSql).toContain('AND meta.bindings_qualification_run_id = cycle.qualification_run_id')
    expect(settleSql).toContain('AND meta.bindings_strategy_protocol_hash = cycle.strategy_protocol_hash')
    expect(settleSql).toContain('AND meta.bindings_snapshot_id = cycle.snapshot_id')
    expect(settleSql).toContain('AND meta.submission_cutoff_at = cycle.submission_cutoff_at')
    // Bound cycles split into index-driven metadata probes and expression-indexed legacy fallbacks;
    // unbound lookups retain their expression index probes over decision history.
    expect(settleSql).not.toContain('COALESCE(\n              meta.authority_generation_hash,')
    const metaIndexProbes =
      settleSql!.split('AND meta.authority_generation_hash = generation.generation_hash').length - 1
    const rawBoundIndexProbes =
      settleSql!.split("ON decision.document #>> '{bindings,authorityGenerationHash}' = generation.generation_hash")
        .length - 1
    const indexedUnboundLookups =
      settleSql!.split("WHERE decision.document #>> '{bindings,authorityGenerationHash}' = generation.generation_hash")
        .length - 1
    expect(metaIndexProbes).toBe(3)
    expect(rawBoundIndexProbes).toBe(3)
    expect(indexedUnboundLookups).toBe(2)
  })
})
