import { expect, test } from 'bun:test'
import type { PgClient } from '@effect/sql-pg'
import { Effect, Exit, Result } from 'effect'

import type { StreamingVerifiedSnapshotReference } from '../../market-data/streaming/reference'
import { decodeCycleDecisionDocument, type CycleDecisionDocument } from '../../shadow-decision-contract'
import { decisionConstructionFixture } from '../../shadow-decision-worker.test-support'
import type { AutonomousCycle } from '../model'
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

const storedCycleRow = (cycle: AutonomousCycle) => ({
  cycle_id: cycle.identity.cycleId,
  schema_version: cycle.schemaVersion,
  identity_schema_version: cycle.identity.schemaVersion,
  strategy_name: cycle.identity.strategyName,
  qualification_run_id: cycle.identity.qualificationRunId,
  strategy_protocol_hash: cycle.identity.strategyProtocolHash,
  account_id: cycle.identity.accountId,
  entry_attempt_ordinal: cycle.identity.entryAttemptOrdinal,
  signal_session_date: null,
  signal_calendar_version: null,
  execution_policy_schema_version: cycle.identity.executionPolicy.schemaVersion,
  execution_policy_hash: cycle.identity.executionPolicy.executionPolicyHash,
  strategy_execution_model_hash: cycle.identity.executionPolicy.strategyExecutionModelHash,
  submission_window_ms: Date.parse(cycle.window.submissionCutoffAt) - Date.parse(cycle.window.submissionOpenAt),
  submission_cutoff_before_open_ms: null,
  submission_cutoff_after_open_ms: null,
  warmup_after_open_ms: cycle.identity.executionPolicy.warmupAfterOpenMs,
  submission_cutoff_before_close_ms: cycle.identity.executionPolicy.submissionCutoffBeforeCloseMs,
  window_schema_version: cycle.window.schemaVersion,
  execution_calendar_schema_version: cycle.window.executionCalendarSchemaVersion,
  execution_calendar_source: cycle.window.executionCalendarSource,
  execution_calendar_hash: cycle.window.executionCalendarHash,
  execution_session_date: cycle.window.executionSessionDate,
  signal_close_at: null,
  publication_deadline_at: null,
  submission_open_at: new Date(cycle.window.submissionOpenAt),
  execution_open_at: new Date(cycle.window.executionOpenAt),
  execution_close_at: new Date(cycle.window.executionCloseAt),
  submission_cutoff_at: new Date(cycle.window.submissionCutoffAt),
  state: cycle.state,
  snapshot_id: cycle.bindings.snapshotId ?? null,
  decision_hash: cycle.bindings.decisionHash ?? null,
  terminal_reason: cycle.terminalReason ?? null,
  state_version: cycle.stateVersion,
  created_at: new Date(cycle.createdAt),
  updated_at: new Date(cycle.updatedAt),
  terminal_at: cycle.terminalAt === undefined ? null : new Date(cycle.terminalAt),
})

test('persistIntradaySnapshotReference inserts and verifies conflict in a single CTE round-trip', async () => {
  const fixture = await Effect.runPromise(decisionConstructionFixture)
  const document = Result.getOrThrow(decodeCycleDecisionDocument(fixture.expected))
  const ref = snapshotRefFixture(document.bindings.snapshotId)
  const cycle = fixture.input.cycle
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
    if (queryText.includes('WITH candidate AS MATERIALIZED')) {
      return [{ snapshot_id: ref.manifest.snapshotId, inserted: false, matches: true }]
    }
    return [storedCycleRow(cycle)]
  })
  let readLockedCalls = 0
  const programs = makeCycleBindingPrograms(
    sql,
    {
      decisionEvidenceMismatch: () => Effect.succeed(null),
      retainDecisionInput: () => Effect.void,
    } as unknown as CycleQueries,
    {
      readLocked: () => {
        readLockedCalls += 1
        return Effect.succeed(cycle)
      },
      requireApplied: () => Effect.void,
    } as unknown as CycleMutationPrimitives,
  )
  const receipt = await Effect.runPromise(
    programs.bindDecision(document.bindings.cycleId, document, document.createdAt, {
      streamingSnapshotReferences: [ref],
    }),
  )
  expect(receipt.changed).toBe(true)
  expect(readLockedCalls).toBe(1)
  expect(executed.filter((q) => q.includes('WITH candidate AS MATERIALIZED'))).toHaveLength(1)
  expect(executed.filter((q) => q.includes('SELECT EXISTS'))).toHaveLength(0)
  expect(executed.filter((q) => q.includes('INSERT INTO'))).toHaveLength(2)
})

test('persistIntradaySnapshotReference rechecks concurrent conflicts with a fresh statement snapshot', async () => {
  const fixture = await Effect.runPromise(decisionConstructionFixture)
  const document = Result.getOrThrow(decodeCycleDecisionDocument(fixture.expected))
  const ref = snapshotRefFixture(document.bindings.snapshotId)
  const cycle = fixture.input.cycle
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
    if (queryText.includes('WITH candidate AS MATERIALIZED')) {
      return [{ snapshot_id: ref.manifest.snapshotId, inserted: false, matches: false }]
    }
    if (queryText.includes('SELECT EXISTS')) return [{ matches: true }]
    return [storedCycleRow(cycle)]
  })
  let readLockedCalls = 0
  const programs = makeCycleBindingPrograms(
    sql,
    {
      decisionEvidenceMismatch: () => Effect.succeed(null),
      retainDecisionInput: () => Effect.void,
    } as unknown as CycleQueries,
    {
      readLocked: () => {
        readLockedCalls += 1
        return Effect.succeed(cycle)
      },
      requireApplied: () => Effect.void,
    } as unknown as CycleMutationPrimitives,
  )
  const receipt = await Effect.runPromise(
    programs.bindDecision(document.bindings.cycleId, document, document.createdAt, {
      streamingSnapshotReferences: [ref],
    }),
  )
  expect(receipt.changed).toBe(true)
  expect(readLockedCalls).toBe(1)
  expect(executed.filter((q) => q.includes('WITH candidate AS MATERIALIZED'))).toHaveLength(1)
  expect(executed.filter((q) => q.includes('SELECT EXISTS'))).toHaveLength(1)
})

test('persistIntradaySnapshotReference rejects divergent manifests after fresh statement snapshot recheck', async () => {
  const fixture = await Effect.runPromise(decisionConstructionFixture)
  const document = Result.getOrThrow(decodeCycleDecisionDocument(fixture.expected))
  const ref = snapshotRefFixture(document.bindings.snapshotId)
  const { sql, executed } = makeSnapshotReferenceSqlMock((queryText) => {
    if (queryText.includes('WITH candidate AS MATERIALIZED')) {
      return [{ snapshot_id: ref.manifest.snapshotId, inserted: false, matches: false }]
    }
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

test('persistDecisionEvidence batches multiple snapshot references in one CTE round-trip and rejects divergent rows', async () => {
  const fixture = await Effect.runPromise(decisionConstructionFixture)
  const document = Result.getOrThrow(decodeCycleDecisionDocument(fixture.expected))
  const ref1 = snapshotRefFixture(document.bindings.snapshotId)
  const ref2 = snapshotRefFixture('d'.repeat(64))
  const cycle = fixture.input.cycle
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
    if (queryText.includes('WITH candidate AS MATERIALIZED')) {
      return [
        { snapshot_id: ref1.manifest.snapshotId, inserted: true, matches: true },
        { snapshot_id: ref2.manifest.snapshotId, inserted: false, matches: false },
      ]
    }
    if (queryText.includes('SELECT EXISTS')) return [{ matches: false }]
    return [storedCycleRow(cycle)]
  })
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
        streamingSnapshotReferences: [ref1, ref2],
      })
      .pipe(Effect.result),
  )
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) expect(result.failure.failure).toBe('conflict')
  expect(executed.filter((q) => q.includes('WITH candidate AS MATERIALIZED'))).toHaveLength(1)
  expect(executed.filter((q) => q.includes('SELECT EXISTS'))).toHaveLength(1)
})
