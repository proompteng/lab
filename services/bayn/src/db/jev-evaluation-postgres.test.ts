import { makePostgresFixture } from '../testing/postgres-fixture.test-support'
import { describe, expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Clock, Effect, Effectable, Exit, Redacted, Result } from 'effect'
import { Reactivity } from 'effect/reactivity'
import type { Statement } from 'effect/sql/Statement'
import { TestClock } from 'effect/testing'

import { canonicalHashV1Result } from '../hash'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  usableEntryBatchInferences,
} from '../jev/batch'
import { JevOutcome } from '../jev/evidence'
import { nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import { defaultJevProtocolDocument } from '../jev/protocol'
import { makeJevEvaluationStore } from './jev-evaluation-postgres'
import { readJevEvaluationEvidence } from './jev-evaluation-read'

const fixture = nativeJevFixture(undefined, undefined, 'receipt-cohort-test', {
  ...defaultJevProtocolDocument,
  candidateSymbols: ['AAPL', 'AMZN', 'GOOGL', 'NVDA'],
})
const { batchPlan: plan, batchResult: batch } = nativeJevDecisionEvidence(fixture)
const entries = plan.candidates.map((candidate, index) => {
  const result = batch.candidates[index]
  if (candidate.status !== 'REQUESTED' || result?.status !== 'RESOLVED' || result.receipt === null)
    throw new Error('Receipt timing fixture requires four completed candidates')
  return { request: candidate.request, receipt: result.receipt }
})

const recordWithStatementLatency = (remainingMs: number) =>
  Effect.scoped(
    Effect.gen(function* () {
      const queries: string[] = []
      let commits = 0
      const client = yield* makePostgresFixture({
        acquirer: Effect.die('Receipt timing test must not connect to PostgreSQL'),
        compiler: PgClient.makeCompiler(undefined, false),
        spanAttributes: [],
      })
      const sql = new Proxy(client, {
        apply(target, receiver, args) {
          const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
          const [query] = statement.compile()
          const observed = Effectable.Prototype({
            label: 'Receipt timing statement',
            evaluate: () =>
              Effect.sync(() => queries.push(query)).pipe(
                Effect.andThen(TestClock.adjust(40)),
                Effect.andThen(
                  Effect.sync(() => {
                    if (query.includes('SELECT plan.batch_id')) return [{ batch_id: plan.batchId }]
                    if (query.includes('SELECT request_id,payload'))
                      return entries.map(({ request }) => ({ request_id: request.requestId, payload: request }))
                    if (query.includes('SELECT request.request_id'))
                      return entries.map(({ request, receipt }) => ({
                        request_id: request.requestId,
                        request,
                        receipt: null,
                        resolution: null,
                        handoff: receipt.outcome.status === 'COMPLETED' ? receipt.outcome.completion.handoff : null,
                      }))
                    if (query.includes('JOIN intraday_candidate_observations'))
                      return [
                        {
                          content_hash: Result.getOrThrow(canonicalHashV1Result(fixture.observation.payload)),
                          payload: fixture.observation.payload,
                          matching_request_ids: entries.map(({ request }) => request.requestId),
                        },
                      ]
                    if (query.includes('INSERT INTO jev_evaluation_receipts')) return []
                    if (query.includes('jev_evaluation_receipts') && query.includes('AS matches'))
                      return [{ matches: true }]
                    if (query.includes('INSERT INTO jev_evaluation_resolutions'))
                      return entries.map(({ request }) => ({ request_id: request.requestId }))
                    throw new Error(`Unexpected receipt timing query: ${query}`)
                  }),
                ),
              ),
          })
          return new Proxy(statement, {
            get(target, property, receiver) {
              return Object.hasOwn(observed, property)
                ? Reflect.get(observed, property, receiver)
                : Reflect.get(target, property, receiver)
            },
          })
        },
        get(target, property, receiver) {
          if (property === 'withTransaction')
            return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              effect.pipe(
                Effect.onExit((exit) =>
                  Exit.isSuccess(exit)
                    ? TestClock.adjust(40).pipe(Effect.andThen(Effect.sync(() => commits++)))
                    : Effect.void,
                ),
              )
          if (property === 'json') return (value: unknown) => client`${JSON.stringify(value)}::jsonb`
          return Reflect.get(target, property, receiver)
        },
      })
      const start = Date.parse(plan.expiresAt) - remainingMs
      yield* TestClock.setTime(start)
      const store = yield* makeJevEvaluationStore.pipe(Effect.provideService(PgClient.PgClient, sql))
      const resolutions = yield* store.recordAll(entries)
      const finishedAt = yield* Clock.currentTimeMillis
      return {
        statements: queries.length,
        commits,
        elapsedMs: finishedAt - start,
        resolutions,
        usable: Result.isSuccess(usableEntryBatchInferences(plan, batch, finishedAt, JevBatchPlanVersion.V8)),
      }
    }),
  ).pipe(Effect.provide(TestClock.layer()), Effect.provide(Reactivity.layer))

test('cohort receipt persistence keeps a completed batch usable within its original deadline', async () => {
  const result = await Effect.runPromise(recordWithStatementLatency(500))
  expect(result).toMatchObject({ statements: 7, commits: 1, elapsedMs: 320, usable: true })
  expect(result.resolutions.size).toBe(4)
  for (const candidate of batch.candidates) {
    if (candidate.status === 'RESOLVED')
      expect(result.resolutions.get(candidate.requestId)).toEqual(candidate.resolution)
  }
})

test('cohort persistence cannot make evidence usable after the original deadline', async () => {
  const result = await Effect.runPromise(recordWithStatementLatency(200))
  expect(result).toMatchObject({ commits: 1, usable: false })
  expect(result.resolutions.size).toBe(4)
})

describe('readJevEvaluationEvidence scheduling and handoff validation', () => {
  const readBaseFixture = nativeJevFixture()
  const { batchPlan: readPlan, batchResult: readResult } = nativeJevDecisionEvidence(readBaseFixture)
  const readRows = readPlan.candidates
    .flatMap((candidate, index) => {
      const result = readResult.candidates[index]
      if (
        candidate.status !== JevCandidatePlanStatus.Requested ||
        result?.status !== JevCandidateResultStatus.Resolved ||
        result.receipt?.outcome.status !== JevOutcome.Completed
      )
        return []
      return [
        {
          request_id: candidate.request.requestId,
          request: candidate.request,
          receipt: result.receipt,
          handoff: result.receipt.outcome.completion.handoff,
          resolution: result.resolution,
        },
      ]
    })
    .slice(0, 2)

  const readFixture = (onObservation: () => void, corruptHandoff = false) =>
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* PgClient.make({
          url: Redacted.make('postgres://unused@127.0.0.1:1/unused_test'),
          minConnections: 0,
          stream: () => {
            throw new Error('Evidence scheduling test must not connect')
          },
        })
        const copied = structuredClone(readRows)
        if (corruptHandoff && copied[0])
          copied[0] = { ...copied[0], handoff: { ...copied[0].handoff, handoffHash: '0'.repeat(64) } }
        const mocked = new Proxy(sql, {
          apply(target, receiver, args) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
            const query = statement.compile()[0]
            const observed = Effectable.Prototype({
              label: 'Evidence fixture statement',
              evaluate: () =>
                Effect.sync(() => {
                  if (query.includes('FROM jev_evaluation_requests')) return copied
                  if (query.includes('JOIN intraday_candidate_observations')) {
                    onObservation()
                    return [
                      {
                        content_hash: Result.getOrThrow(canonicalHashV1Result(readBaseFixture.observation.payload)),
                        payload: readBaseFixture.observation.payload,
                        matching_request_ids: copied.map((row) => row.request_id),
                      },
                    ]
                  }
                  throw new Error('Unexpected evidence fixture query')
                }),
            })
            return new Proxy(statement, {
              get(target, property, receiver) {
                return Object.hasOwn(observed, property)
                  ? Reflect.get(observed, property, receiver)
                  : Reflect.get(target, property, receiver)
              },
            })
          },
        })
        return yield* readJevEvaluationEvidence(
          mocked,
          copied.map((row) => row.request_id),
        )
      }),
    ).pipe(Effect.provide(Reactivity.layer))

  test('candidate evidence validation services the event loop before completing the receipt cohort', async () => {
    let serviced = false
    let immediate: ReturnType<typeof setImmediate> | undefined
    try {
      const result = await Effect.runPromise(
        readFixture(() => {
          immediate = setImmediate(() => {
            serviced = true
          })
        }),
      )
      expect(serviced).toBe(true)
      expect(readRows).toHaveLength(2)
      expect(result.evidence.size).toBe(readRows.length)
      expect([...result.evidence.keys()]).toEqual(readRows.map((row) => row.request_id))
      for (const row of readRows)
        expect(result.evidence.get(row.request_id)).toEqual({
          request: row.request,
          receipt: row.receipt,
          resolution: row.resolution,
        })
    } finally {
      if (immediate) clearImmediate(immediate)
    }
  })

  test('candidate evidence validation remains interruptible between receipt chunks', async () => {
    const controller = new AbortController()
    let immediate: ReturnType<typeof setImmediate> | undefined
    try {
      const exit = await Effect.runPromiseExit(
        readFixture(() => {
          immediate = setImmediate(() => controller.abort())
        }),
        { signal: controller.signal },
      )
      expect(Exit.hasInterrupts(exit)).toBe(true)
    } finally {
      if (immediate) clearImmediate(immediate)
    }
  })

  test('candidate evidence scheduling does not accept a substituted committed handoff', async () => {
    const exit = await Effect.runPromiseExit(readFixture(() => {}, true))
    expect(Exit.isFailure(exit)).toBe(true)
  })
})
