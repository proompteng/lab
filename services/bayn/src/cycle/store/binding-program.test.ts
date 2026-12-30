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

const storedCycleRow = (
  cycle: AutonomousCycle,
  snapshotId: string,
  decisionHash: string,
  updatedAt: string,
): Record<string, unknown> => ({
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
  snapshot_id: snapshotId,
  decision_hash: decisionHash,
  terminal_reason: cycle.terminalReason ?? null,
  state_version: cycle.stateVersion + 1,
  created_at: new Date(cycle.createdAt),
  updated_at: new Date(updatedAt),
  terminal_at: cycle.terminalAt === undefined ? null : new Date(cycle.terminalAt),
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
    if (queryText.includes('WITH candidate AS MATERIALIZED')) return [{ matched: true }]
    return [storedCycleRow(cycle, document.bindings.snapshotId, document.contentHash, document.createdAt)]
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
    if (queryText.includes('WITH candidate AS MATERIALIZED')) return [{ matched: false }]
    if (queryText.includes('SELECT EXISTS')) return [{ matches: true }]
    return [storedCycleRow(cycle, document.bindings.snapshotId, document.contentHash, document.createdAt)]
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
    if (queryText.includes('WITH candidate AS MATERIALIZED')) return [{ matched: false }]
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

test('bindDecision folds matching streaming snapshot reference into combined persister and rejects divergence', async () => {
  const fixture = await Effect.runPromise(decisionConstructionFixture)
  const document = Result.getOrThrow(decodeCycleDecisionDocument(fixture.expected))
  if (document.mode !== 'PAPER' || document.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7') {
    throw new Error('Expected PAPER Jev entry decision fixture')
  }
  const observationManifest = document.strategyDecision.evidence.observation.manifest as Record<string, unknown>
  const matchingRef = {
    schemaVersion: 'bayn.streaming-snapshot-reference.v1' as const,
    manifest: observationManifest,
  } as unknown as StreamingVerifiedSnapshotReference
  const cycle = fixture.input.cycle
  const { makeCycleQueries } = await import('./queries')

  // Simulate snapshot_ref_matched=true on first insert and false on divergence.
  let diverge = false
  const foldedQueries: string[] = []
  const foldedSql = new Proxy(
    (strings: TemplateStringsArray, ..._values: unknown[]) => {
      const q = strings.join('?')
      foldedQueries.push(q)
      if (q.includes('snapshot_ref_inserted')) {
        return Effect.succeed([
          {
            mismatch: diverge ? 'DECISION_MARKET_DATA' : null,
            decision_hash: diverge ? null : document.contentHash,
            tuple_version: diverge ? null : '1:1:(0,1):1:0',
            snapshot_ref_matched: !diverge,
          },
        ])
      }
      if (q.includes('SELECT EXISTS')) return Effect.succeed([{ matches: false }])
      if (q.includes('INSERT INTO')) return Effect.succeed([{ snapshot_id: document.bindings.snapshotId }])
      return Effect.succeed([
        storedCycleRow(cycle, document.bindings.snapshotId, document.contentHash, document.createdAt),
      ])
    },
    {
      get(_target, key) {
        if (key === 'json') return (value: unknown) => value
        if (key === 'withTransaction') return <A, E, R>(effect: Effect.Effect<A, E, R>) => effect
        return undefined
      },
      apply(target, _thisArg, args) {
        if (typeof args[0] === 'string') return args[0]
        return target(args[0] as TemplateStringsArray, ...args.slice(1))
      },
    },
  ) as unknown as PgClient.PgClient
  const foldedPrograms = makeCycleBindingPrograms(foldedSql, makeCycleQueries(foldedSql), {
    readLocked: () => Effect.succeed(cycle),
    requireApplied: () => Effect.void,
  } as unknown as CycleMutationPrimitives)

  const ok = await Effect.runPromise(
    foldedPrograms.bindDecision(document.bindings.cycleId, document, document.createdAt, {
      streamingSnapshotReferences: [matchingRef],
    }),
  )
  expect(ok.changed).toBe(true)
  expect(foldedQueries.filter((q) => q.includes('snapshot_ref_inserted'))).toHaveLength(1)
  expect(foldedQueries.filter((q) => q.includes('WITH candidate AS MATERIALIZED'))).toHaveLength(0)

  diverge = true
  const rejected = await Effect.runPromise(
    foldedPrograms
      .bindDecision(document.bindings.cycleId, document, document.createdAt, {
        streamingSnapshotReferences: [matchingRef],
      })
      .pipe(Effect.result),
  )
  expect(Result.isFailure(rejected)).toBe(true)
  if (Result.isFailure(rejected)) expect(rejected.failure.failure).toBe('conflict')
})

test('persistDecisionWithEvidence consumes pricing_ref_check when shared snapshot is folded as pricing evidence', async () => {
  const fixture = await Effect.runPromise(decisionConstructionFixture)
  const document = Result.getOrThrow(decodeCycleDecisionDocument(fixture.expected))
  if (document.mode !== 'PAPER' || document.bindings.executionMarketData === undefined) {
    throw new Error('Expected PAPER decision fixture with executionMarketData')
  }
  const pricing = document.bindings.executionMarketData
  if (pricing.schemaVersion !== 'bayn.execution-market-data-binding.v3') {
    throw new Error('Expected streaming v3 executionMarketData binding')
  }
  // Simulate a non-chart-entry decision sharing the same streaming snapshot for both decision
  // and execution pricing evidence (e.g. intraday-alpha target where decisionMarketData is omitted).
  const { decisionMarketData: _omitted, ...bindingsWithoutDecisionMd } = document.bindings
  const sharedDoc: CycleDecisionDocument = {
    ...document,
    bindings: {
      ...bindingsWithoutDecisionMd,
      snapshotId: pricing.snapshotId,
      snapshotContentHash: pricing.contentHash,
      snapshotFinalizedAt: pricing.observedAt,
    },
  }
  const { schemaVersion: _bindingVersion, snapshotSchemaVersion, ...manifestMaterial } = pricing
  const pricingRef = {
    schemaVersion: 'bayn.streaming-snapshot-reference.v1' as const,
    manifest: { ...manifestMaterial, schemaVersion: snapshotSchemaVersion },
  } as unknown as StreamingVerifiedSnapshotReference

  const { makeCycleQueries, getCombinedDecisionPersister } = await import('./queries')
  const capturedSql: string[] = []
  const flattenFragment = (value: unknown): string => {
    if (value === null || value === undefined || typeof value !== 'object') return ''
    if (Array.isArray(value)) return value.map(flattenFragment).join(' ')
    const record = value as { readonly __rendered?: string }
    return typeof record.__rendered === 'string' ? record.__rendered : ''
  }
  const captureSql = new Proxy(
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      const rendered = strings.map((s, i) => s + (i < values.length ? flattenFragment(values[i]) : '')).join('')
      const effect = Effect.suspend(() => {
        capturedSql.push(rendered)
        if (rendered.includes('pricing_ref_inserted')) {
          return Effect.succeed([
            {
              mismatch: null,
              decision_hash: sharedDoc.contentHash,
              tuple_version: '1:1:(0,1):1:0',
              pricing_ref_matched: true,
            },
          ])
        }
        return Effect.succeed([])
      })
      return Object.assign(effect, { __rendered: rendered })
    },
    {
      get(_target, key) {
        if (key === 'json') return (value: unknown) => value
        if (key === 'withTransaction') return <A, E, R>(effect: Effect.Effect<A, E, R>) => effect
        return undefined
      },
      apply(target, _thisArg, args) {
        if (typeof args[0] === 'string') return args[0]
        return target(args[0] as TemplateStringsArray, ...args.slice(1))
      },
    },
  ) as unknown as PgClient.PgClient

  const queries = makeCycleQueries(captureSql)
  const combinedPersister = getCombinedDecisionPersister(queries.decisionEvidenceMismatch)
  expect(combinedPersister).toBeDefined()
  const result = await Effect.runPromise(
    combinedPersister!(sharedDoc.bindings.cycleId, sharedDoc, {
      foldedPricingSnapshotReference: pricingRef,
    }),
  )
  expect(result.mismatch).toBeNull()
  expect(result.decisionHash).toBe(sharedDoc.contentHash)
  expect(capturedSql).toHaveLength(1)
  const statement = capturedSql[0]!
  expect(statement).toContain('pricing_ref_inserted')
  expect(statement.match(/pricing_ref_check\.matched/g)?.length ?? 0).toBeGreaterThanOrEqual(2)
  expect(statement).not.toContain('FROM streaming_snapshot_references AS snapshot')
})
