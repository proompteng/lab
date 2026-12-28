import { expect, test } from 'bun:test'
import type { PgClient } from '@effect/sql-pg'
import { Effect, Exit, Result } from 'effect'

import type { StreamingVerifiedSnapshotReference } from '../../market-data/streaming/reference'
import { decodeCycleDecisionDocument, type CycleDecisionDocument } from '../../shadow-decision-contract'
import { decisionConstructionFixture } from '../../shadow-decision-worker.test-support'
import { makeCycleBindingPrograms } from './binding-program'
import type { CycleMutationPrimitives } from './mutations'
import type { CycleQueries } from './queries'

test('malformed decision binding fails before any database work', async () => {
  let databaseCalls = 0
  const sql = (() => {
    databaseCalls += 1
    return Effect.die('Unexpected database work before decision validation')
  }) as unknown as PgClient.PgClient
  const programs = makeCycleBindingPrograms(sql, {} as CycleQueries, {} as CycleMutationPrimitives)
  const result = await Effect.runPromise(
    programs.bindDecision('a'.repeat(64), {} as CycleDecisionDocument, '2026-10-14T00:00:00.000Z').pipe(Effect.exit),
  )
  expect(Exit.isFailure(result)).toBe(true)
  expect(databaseCalls).toBe(0)
})

const snapshotRefFixture = (snapshotId: string): StreamingVerifiedSnapshotReference =>
  ({
    schemaVersion: 'bayn.streaming-snapshot-reference.v1',
    manifest: {
      snapshotId,
      contentHash: 'b'.repeat(64),
      observedAt: '2026-10-14T14:30:00.000Z',
    },
  }) as unknown as StreamingVerifiedSnapshotReference

const makeSnapshotReferenceSqlMock = (onQuery: (queryText: string) => ReadonlyArray<Record<string, unknown>>) => {
  const executed: string[] = []
  const handler = (strings: TemplateStringsArray, ..._values: unknown[]) => {
    const queryText = strings.join('?')
    executed.push(queryText)
    return Effect.succeed(onQuery(queryText))
  }
  const sql = new Proxy(handler, {
    get(_target, key) {
      if (key === 'json') return (value: unknown) => value
      if (key === 'withTransaction') return <A, E, R>(effect: Effect.Effect<A, E, R>) => effect
      return undefined
    },
    apply(_target, _thisArg, args) {
      if (typeof args[0] === 'string') return args[0]
      return handler(args[0] as TemplateStringsArray, ...args.slice(1))
    },
  }) as unknown as PgClient.PgClient
  return { sql, executed }
}

test('persistIntradaySnapshotReference inserts and verifies conflict in a single CTE round-trip', async () => {
  const fixture = await Effect.runPromise(decisionConstructionFixture)
  const document = Result.getOrThrow(decodeCycleDecisionDocument(fixture.expected))
  const ref = snapshotRefFixture(document.bindings.snapshotId)
  const { sql, executed } = makeSnapshotReferenceSqlMock((queryText) => {
    if (queryText.includes('INSERT INTO autonomous_cycle_shadow_decisions')) {
      return [
        {
          decision_hash: document.contentHash,
          tuple_version: '1:1:(0,1):1:0',
          document_digest: 'c'.repeat(64),
          document_bytes: 1234,
        },
      ]
    }
    if (queryText.includes('WITH candidate AS MATERIALIZED')) return [{ inserted: false, matches: true }]
    return [{ cycle_id: document.bindings.cycleId }]
  })
  const cycle = fixture.input.cycle
  const programs = makeCycleBindingPrograms(
    sql,
    {
      decisionEvidenceMismatch: () => Effect.succeed(null),
      retainDecisionInput: () => Effect.void,
    } as unknown as CycleQueries,
    {
      readLocked: () => Effect.succeed(cycle),
      requireApplied: () => Effect.void,
    } as unknown as CycleMutationPrimitives,
  )
  const receipt = await Effect.runPromise(
    programs.bindDecision(document.bindings.cycleId, document, document.createdAt, {
      streamingSnapshotReferences: [ref],
    }),
  )
  expect(receipt.changed).toBe(true)
  expect(executed.filter((q) => q.includes('WITH candidate AS MATERIALIZED'))).toHaveLength(1)
  expect(executed.filter((q) => q.includes('SELECT EXISTS'))).toHaveLength(0)
  expect(executed.filter((q) => q.includes('INSERT INTO'))).toHaveLength(2)
})

test('persistIntradaySnapshotReference rechecks concurrent conflicts with a fresh statement snapshot', async () => {
  const fixture = await Effect.runPromise(decisionConstructionFixture)
  const document = Result.getOrThrow(decodeCycleDecisionDocument(fixture.expected))
  const ref = snapshotRefFixture(document.bindings.snapshotId)
  const { sql, executed } = makeSnapshotReferenceSqlMock((queryText) => {
    if (queryText.includes('INSERT INTO autonomous_cycle_shadow_decisions')) {
      return [
        {
          decision_hash: document.contentHash,
          tuple_version: '1:1:(0,1):1:0',
          document_digest: 'c'.repeat(64),
          document_bytes: 1234,
        },
      ]
    }
    if (queryText.includes('WITH candidate AS MATERIALIZED')) return [{ inserted: false, matches: false }]
    if (queryText.includes('SELECT EXISTS')) return [{ matches: true }]
    return [{ cycle_id: document.bindings.cycleId }]
  })
  const cycle = fixture.input.cycle
  const programs = makeCycleBindingPrograms(
    sql,
    {
      decisionEvidenceMismatch: () => Effect.succeed(null),
      retainDecisionInput: () => Effect.void,
    } as unknown as CycleQueries,
    {
      readLocked: () => Effect.succeed(cycle),
      requireApplied: () => Effect.void,
    } as unknown as CycleMutationPrimitives,
  )
  const receipt = await Effect.runPromise(
    programs.bindDecision(document.bindings.cycleId, document, document.createdAt, {
      streamingSnapshotReferences: [ref],
    }),
  )
  expect(receipt.changed).toBe(true)
  expect(executed.filter((q) => q.includes('WITH candidate AS MATERIALIZED'))).toHaveLength(1)
  expect(executed.filter((q) => q.includes('SELECT EXISTS'))).toHaveLength(1)
})

test('persistIntradaySnapshotReference rejects divergent manifests after fresh statement snapshot recheck', async () => {
  const fixture = await Effect.runPromise(decisionConstructionFixture)
  const document = Result.getOrThrow(decodeCycleDecisionDocument(fixture.expected))
  const ref = snapshotRefFixture(document.bindings.snapshotId)
  const { sql, executed } = makeSnapshotReferenceSqlMock((queryText) => {
    if (queryText.includes('WITH candidate AS MATERIALIZED')) return [{ inserted: false, matches: false }]
    if (queryText.includes('SELECT EXISTS')) return [{ matches: false }]
    return []
  })
  const cycle = fixture.input.cycle
  const programs = makeCycleBindingPrograms(
    sql,
    {
      decisionEvidenceMismatch: () => Effect.succeed(null),
      retainDecisionInput: () => Effect.void,
    } as unknown as CycleQueries,
    {
      readLocked: () => Effect.succeed(cycle),
      requireApplied: () => Effect.void,
    } as unknown as CycleMutationPrimitives,
  )
  const result = await Effect.runPromise(
    programs
      .bindDecision(document.bindings.cycleId, document, document.createdAt, {
        streamingSnapshotReferences: [ref],
      })
      .pipe(Effect.result),
  )
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) {
    expect(result.failure.failure).toBe('conflict')
  }
  expect(executed.filter((q) => q.includes('WITH candidate AS MATERIALIZED'))).toHaveLength(1)
  expect(executed.filter((q) => q.includes('SELECT EXISTS'))).toHaveLength(1)
})
