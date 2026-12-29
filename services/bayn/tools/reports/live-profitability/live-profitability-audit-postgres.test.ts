import { expect, test } from 'bun:test'
import { Effect, Fiber, Result, Schema } from 'effect'
import { SerializationError, SqlError } from 'effect/sql/SqlError'
import { TestClock } from 'effect/testing'

import { BrokerEnvironment } from '@/src/broker/identity'
import { MarketCalendarObservationSchema } from '@/src/broker/alpaca/model'
import { normalizeMarketCalendarResult } from '@/src/broker/alpaca/normalizers'
import { DecisionConstruction } from '@/src/decision-construction'
import { provideTestLayer } from '@/src/effect-test-support'
import { retryableOperationalError } from '@/src/errors'
import { JevExitReason } from '@/src/jev/exit'
import { OrderSide, OrderStatus, OrderType, TerminalOutcome, type Position } from '@/src/execution/contracts'
import {
  candidateJevProtocolV51Document,
  candidateJevProtocolV52Document,
  candidateJevProtocolV53Document,
  candidateJevProtocolV54Document,
  candidateJevProtocolV55Document,
  candidateJevProtocolV56Document,
  candidateJevProtocolV57Document,
  candidateJevProtocolV58Document,
  defaultJevProtocolDocument,
  retainedJevProtocolV40Document,
  retainedJevProtocolV41Document,
  retainedJevProtocolV44Document,
  retainedJevProtocolV45Document,
  retainedJevProtocolV46Document,
  retainedJevProtocolV47Document,
  retainedJevProtocolV49Document,
} from '@/src/jev/protocol'
import { prepareClosingExecutionCycleDecision } from '@/src/observe-composition/decision-builder'
import { constructExecutionDecision, constructObserveShadowDecision } from '@/src/shadow-decision'
import { reconciledStateHash } from '@/src/reconciliation/broker-model'
import { nativeAlphaDecisionFixture } from '@/src/strategy/intraday-alpha/alpha-decision.test-support'
import { makePersistenceDocumentFixture } from '@/src/system-assessment/decision-persistence.test-support'
import { postgresQueryFixture } from '@/src/testing/postgres-fixture.test-support'
import { analyzeProfitability } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { decodeAuditInput, EntrySkipReason } from '@/tools/reports/live-profitability/evidence'
import {
  auditDecisionWorkerCount,
  bindReleaseOrigins,
  extractXenonSkippedEntries,
  extractXenonSystemOneDecisionAudit,
  projectAuditDecisionRow,
  readProfitability,
  readTimedProfitability,
} from '@/tools/reports/live-profitability/live-profitability-audit-postgres'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'

const isSnapshotSetup = (statement: string) =>
  statement === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY' ||
  statement.startsWith('SELECT pg_catalog.set_config(')

test('sandbox audit uses only retained sandbox bindings inside a read-only transaction', async () => {
  const date = '2026-11-27'
  const queries: string[] = []
  const sql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray, ...values: readonly unknown[]) => {
        const statement = parts.join('?').trimStart()
        queries.push(statement)
        if (statement.includes('FROM authority_generations')) {
          expect(values).toEqual(['paper-account', BrokerEnvironment.Sandbox])
          return Effect.succeed([{ key: 'paper-fixture' }])
        }
        if (isSnapshotSetup(statement) || statement.startsWith('WITH bounds')) return Effect.succeed([])
        return Effect.die('Unexpected sandbox audit query')
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )
  const result = await Effect.runPromise(readProfitability(sql, 'paper-account', [date], BrokerEnvironment.Sandbox))
  expect(queries[0]).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
  const timeouts = queries.filter((statement) => statement.includes('timeout'))
  expect(timeouts).toHaveLength(2)
  for (const statement of timeouts) {
    expect(statement).toContain("pg_catalog.set_config('statement_timeout', '25s', true)")
    expect(statement).toContain("pg_catalog.set_config('lock_timeout', '2s', true)")
  }
  expect(queries.some((query) => query.includes('live_capital_grants'))).toBe(false)
  expect(result.sessions).toEqual([])
})

test.each([
  ['ProcessRecoveryConflictInterrupt', 1, 2],
  ['ProcessRecoveryConflictInterrupt', 3, 3],
  ['ExecUpdate', 1, 1],
] as const)('standby snapshot recovery for %s with %i failures', async (routine, failures, attempts) => {
  const error = new SqlError({ reason: new SerializationError({ cause: { code: '40001', routine } }) })
  let transactions = 0
  let bindings = 0
  let cuts = 0
  const sql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray) =>
        Effect.gen(function* () {
          const query = parts.join('?').trimStart()
          if (isSnapshotSetup(query)) return []
          if (query.includes('FROM authority_generations')) {
            bindings++
            return [{ key: 'paper-fixture' }]
          }
          if (!query.startsWith('WITH bounds')) return yield* Effect.die('Unexpected audit query')
          if (++cuts <= failures) return yield* error
          return []
        }),
      {
        withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.andThen(
            Effect.sync(() => transactions++),
            effect,
          ),
      },
    ),
  )
  const result = await Effect.runPromise(
    provideTestLayer(
      Effect.gen(function* () {
        const fiber = yield* readProfitability(sql, 'paper', ['2025-12-19'], BrokerEnvironment.Sandbox).pipe(
          Effect.result,
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust('1 second')
        return yield* Fiber.join(fiber)
      }),
      TestClock.layer(),
    ),
  )
  expect({ transactions, bindings, cuts }).toEqual({ transactions: attempts + 1, bindings: 1, cuts: attempts })
  if (attempts > failures) expect(Result.getOrThrow(result).sessions).toEqual([])
  else expect(result).toEqual(Result.fail(error))
})

test('rejects a late commit that adds a decision before the original session cut', async () => {
  const date = '2026-11-25'
  const endAt = new Date('2026-11-26T05:00:00.000Z')
  let reads = 0
  const sql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray, ...values: readonly unknown[]) => {
        const statement = parts.join('?').trimStart()
        if (isSnapshotSetup(statement)) return Effect.succeed([])
        if (statement.includes('FROM authority_generations')) return Effect.succeed([{ key: 'paper-fixture' }])
        if (statement.startsWith('WITH bounds'))
          return Effect.succeed([{ startAt: new Date(`${date}T05:00:00.000Z`), endAt }])
        if (!statement.startsWith('WITH cycles')) return Effect.die('The audit accepted different decision inventories')
        expect(values.slice(2)).toEqual([
          endAt,
          endAt,
          [
            jevPrograms.JEV_V58.strategyProtocol,
            '3a89ed161395b2f7ea106bb7e769695bb84cfb8112452090cd9ac8bb134dff56',
            'fb57f34a40effffaed0653e4466acc902b23f7c9cacf6f88e960c3d6bedf042c',
            '73eb82de000d7d704e125d1774b631eb60de5a5d8f01b0399fdea8313b27d9f7',
            jevPrograms.JEV_V59.strategyProtocol,
            jevPrograms.JEV_V60.strategyProtocol,
          ],
          endAt,
          endAt,
          endAt,
        ])
        return Effect.succeed(
          reads++ === 0
            ? []
            : [{ source: 'entry', key: 'cycle', cycle_id: 'cycle', decision_hash: 'hash', created_at: new Date(date) }],
        )
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )
  const error = await Effect.runPromise(
    Effect.flip(readProfitability(sql, 'paper-account', [date], BrokerEnvironment.Sandbox)),
  )
  expect(error).toMatchObject({
    _tag: 'AuditScopeError',
    message: `Retained decision inventory changed during audit for ${date}`,
  })
  expect(reads).toBe(2)
})

test.each([
  [retainedJevProtocolV40Document, 'JEV_V40'],
  [retainedJevProtocolV41Document, 'JEV_V41'],
  [retainedJevProtocolV44Document, 'JEV_V44'],
  [retainedJevProtocolV45Document, 'JEV_V45'],
  [retainedJevProtocolV46Document, 'JEV_V46'],
  [retainedJevProtocolV47Document, 'JEV_V47'],
  [retainedJevProtocolV49Document, 'JEV_V49'],
  [defaultJevProtocolDocument, 'JEV_V50'],
  [candidateJevProtocolV51Document, 'JEV_V51'],
  [candidateJevProtocolV52Document, 'JEV_V52'],
  [candidateJevProtocolV53Document, 'JEV_V53'],
  [candidateJevProtocolV54Document, 'JEV_V54'],
  [candidateJevProtocolV55Document, 'JEV_V55'],
  [candidateJevProtocolV56Document, 'JEV_V56'],
  [candidateJevProtocolV57Document, 'JEV_V57'],
  [candidateJevProtocolV58Document, 'JEV_V58'],
] as const)(
  'attributes verified entries to their own Jev protocol',
  async (protocol, sleeve) => {
    const sides = protocol.positionPolicy === 'long-only' ? [OrderSide.Buy] : [OrderSide.Buy, OrderSide.Sell]
    for (const side of sides) {
      const account = 'paper-fixture'
      const document = await Effect.runPromise(
        makePersistenceDocumentFixture(account, 1, side === OrderSide.Sell, protocol),
      )
      const target = document.strategyDecision
      if (target?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Expected a native Jev entry fixture')
      expect(target.evidence.observation.protocol.schemaVersion).toBe(protocol.schemaVersion)
      const [leg] = document.targetPlan.intentTargets
      if (leg === undefined) throw new Error('Expected a planned entry leg')
      const date = target.sessionDate
      const ref = {
        source: 'entry',
        key: document.bindings.cycleId,
        cycle_id: document.bindings.cycleId,
        decision_hash: document.contentHash,
        created_at: new Date(document.createdAt),
      }
      const sql = postgresQueryFixture(
        Object.assign(
          (parts: TemplateStringsArray) => {
            const query = parts.join('?').trimStart()
            if (query.includes('FROM authority_generations')) return Effect.succeed([{ key: 'paper-fixture' }])
            if (query.startsWith('WITH bounds'))
              return Effect.succeed([
                { startAt: new Date(`${date}T04:00:00.000Z`), endAt: new Date(`${date}T23:00:00.000Z`) },
              ])
            if (query.startsWith('WITH cycles')) return Effect.succeed([ref])
            if (query.includes('AS document_json'))
              return Effect.succeed([{ ...ref, document_json: JSON.stringify(document) }])
            if (query.includes('count(*)::integer AS count FROM broker_events')) return Effect.succeed([{ count: 0 }])
            return Effect.succeed([])
          },
          { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
        ),
      )
      const { input, clocks } = await Effect.runPromise(
        readTimedProfitability(sql, account, [date], BrokerEnvironment.Sandbox),
      )
      const evidence = Result.getOrThrow(decodeAuditInput(input))
      expect(clocks.get(date)?.decisions.get(document.orderedIntentIds[0]!)).toBe(document.createdAt)
      expect(clocks.get(date)?.strategyProtocol).toBe(document.bindings.strategyProtocolHash)
      expect(evidence.sessions[0]?.strategyProtocolHashes).toEqual([document.bindings.strategyProtocolHash])
      expect(evidence.sessions[0]?.unverifiedDecisions).toBe(0)
      expect(evidence.sessions[0]?.entries).toEqual([
        expect.objectContaining({
          id: document.orderedIntentIds[0],
          side,
          symbol: leg.symbol,
          sleeve,
          signalMicros: expect.stringMatching(/^\d+$/),
          referenceMicros: expect.stringMatching(/^\d+$/),
          holdMinutes: target.exitPolicy.plans[leg.symbol]?.levels.maximumHoldingMinutes,
        }),
      ])
    }
  },
  15_000,
)

test('samples distinct protocols across NO_TRADE cycles and returns null strategyProtocol when mixed', async () => {
  const account = 'paper-fixture'
  const firstDoc = await Effect.runPromise(
    makePersistenceDocumentFixture(account, 1, false, retainedJevProtocolV49Document),
  )
  const secondDoc = await Effect.runPromise(
    makePersistenceDocumentFixture(account, 2, false, defaultJevProtocolDocument),
  )
  const firstTarget = firstDoc.strategyDecision
  if (firstTarget?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Expected a native Jev entry fixture')
  const date = firstTarget.sessionDate
  const refs = [
    {
      source: 'entry',
      key: firstDoc.bindings.cycleId,
      cycle_id: firstDoc.bindings.cycleId,
      decision_hash: firstDoc.contentHash,
      created_at: new Date(firstDoc.createdAt),
    },
    {
      source: 'entry',
      key: secondDoc.bindings.cycleId,
      cycle_id: secondDoc.bindings.cycleId,
      decision_hash: secondDoc.contentHash,
      created_at: new Date(secondDoc.createdAt),
    },
  ]
  const docs = new Map([
    [firstDoc.bindings.cycleId, { ...refs[0]!, document_json: JSON.stringify(firstDoc) }],
    [secondDoc.bindings.cycleId, { ...refs[1]!, document_json: JSON.stringify(secondDoc) }],
  ])
  const cycleQueries: string[] = []
  const sql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray) => {
        const query = parts.join('?').trimStart()
        if (query.includes('FROM authority_generations')) return Effect.succeed([{ key: 'paper-fixture' }])
        if (query.startsWith('WITH bounds'))
          return Effect.succeed([
            { startAt: new Date(`${date}T04:00:00.000Z`), endAt: new Date(`${date}T23:00:00.000Z`) },
          ])
        if (query.startsWith('WITH cycles')) {
          cycleQueries.push(query)
          return Effect.succeed(refs)
        }
        if (query.includes('AS document_json')) {
          return Effect.succeed([...docs.values()])
        }
        if (query.includes('count(*)::integer AS count FROM broker_events')) return Effect.succeed([{ count: 0 }])
        return Effect.succeed([])
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )
  const { input, clocks } = await Effect.runPromise(
    readTimedProfitability(sql, account, [date], BrokerEnvironment.Sandbox),
  )
  expect(cycleQueries.length).toBeGreaterThanOrEqual(2)
  for (const query of cycleQueries) {
    expect(query).toContain('DISTINCT ON (c.strategy_protocol_hash)')
    expect(query).not.toContain('LIMIT 1')
  }
  expect(firstDoc.bindings.strategyProtocolHash).not.toBe(secondDoc.bindings.strategyProtocolHash)
  expect(clocks.get(date)?.strategyProtocol).toBeNull()
  expect(input.sessions[0]?.strategyProtocolHashes).toEqual(
    [firstDoc.bindings.strategyProtocolHash, secondDoc.bindings.strategyProtocolHash].sort(),
  )
})

test('measures timed and regular-close fills against separate benchmarks when a replan reuses the strategy hash', async () => {
  const date = '2026-11-27'
  const symbol = 'GOOGL'
  const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
    Result.getOrThrow(
      normalizeMarketCalendarResult(
        [{ date, open: '09:30', close: '13:00', session_open: '0400', session_close: '1700' }],
        { start: date, end: date },
      ),
    ),
  )
  const {
    document: entry,
    cycle,
    strategy,
    prepared,
    riskPolicy,
    reconciliation,
  } = await nativeAlphaDecisionFixture({
    calendar,
    snapshot: {
      minutesFromOpen: 32,
      spyProfile: { basePrice: 550, endReturnBps: -55 },
      profiles: {
        GOOGL: {
          basePrice: 274,
          endReturnBps: -60,
          openingRangeLow: 272,
          overridePrevClose: 272.1,
          overrideLatestClose: 271.08,
        },
      },
    },
  })
  const accountId = cycle.identity.accountId
  const [entryIntent] = entry.targetPlan.intentTargets
  if (entryIntent === undefined) throw new Error('Expected a planned entry')

  const quantityAtoms = BigInt(entryIntent.quantityAtoms)
  const partialFillAtoms = (quantityAtoms / 2_000_000_000n) * 1_000_000_000n
  const makeClose = async (
    observedAt: string,
    remainingAtoms: bigint,
    markMicros: bigint,
    replanGenerationHash?: string,
  ) => {
    const position: Position = {
      schemaVersion: 'bayn.position.v2',
      accountId,
      symbol,
      quantityAtoms: String(-remainingAtoms),
      averageEntryPriceMicros: '271080000',
      costBasisMicros: String((-remainingAtoms * 271_080_000n) / 1_000_000_000n),
      marketPriceMicros: String(markMicros),
      marketValueMicros: String((-remainingAtoms * markMicros) / 1_000_000_000n),
      unrealizedPnlMicros: String((remainingAtoms * (271_080_000n - markMicros)) / 1_000_000_000n),
      observedAt,
    }
    const state = {
      ...reconciliation.brokerState,
      account: { ...reconciliation.brokerState.account, observedAt },
      positions: [position],
      positionsObservedAt: observedAt,
      ordersObservedAt: observedAt,
    }
    const hash = Result.getOrThrow(reconciledStateHash(state))
    const cut = { ...state.reconciliation, reconciledAt: observedAt, expectedHash: hash, observedHash: hash }
    const { document: close } = await Effect.runPromise(
      TestClock.setTime(Date.parse(observedAt)).pipe(
        Effect.andThen(
          prepareClosingExecutionCycleDecision({
            input: {
              accountId,
              authorityGenerationHash: entry.bindings.authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy,
              intradayMarketData: {
                check: Effect.void,
                verifyReference: () => Effect.die('Unexpected reference verification'),
                loadSnapshot: () =>
                  Effect.fail(
                    retryableOperationalError({
                      component: 'market-data',
                      operation: 'load',
                      message: 'archive unavailable',
                    }),
                  ),
              },
            },
            preparation: prepared,
            policy: riskPolicy,
            cycle,
            entryDocument: entry,
            closeExpiresAt: `${date}T18:00:00.000Z`,
            ...(replanGenerationHash === undefined ? {} : { replanGenerationHash }),
            reconcile: Effect.succeed({
              ...reconciliation,
              brokerState: { ...state, reconciliation: cut },
              report: { ...reconciliation.report, reconciliation: cut },
              riskContext: {
                ...reconciliation.riskContext,
                authority: { ...reconciliation.riskContext.authority, updatedAt: observedAt },
                authorityObservedAt: observedAt,
              },
            }),
          }),
        ),
        Effect.provideService(DecisionConstruction, {
          observe: constructObserveShadowDecision,
          execution: constructExecutionDecision,
        }),
        // @effect-diagnostics-next-line strictEffectProvide:off -- this test owns its virtual clock
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(close.dispatchable).toBe(true)
    return close
  }
  const timed = await makeClose(`${date}T16:28:02.379Z`, quantityAtoms, 275_880_000n)
  const regular = await makeClose(
    `${date}T17:55:02.000Z`,
    quantityAtoms - partialFillAtoms,
    276_000_000n,
    'a'.repeat(64),
  )
  expect(timed.bindings.strategyDecisionHash).toBe(regular.bindings.strategyDecisionHash)
  expect(timed.contentHash).not.toBe(timed.bindings.strategyDecisionHash)
  expect(timed.orderedIntentIds[0]).not.toBe(regular.orderedIntentIds[0])

  const documents = [entry, timed, regular]
  const decisions = documents.map((document) => ({
    source: document === entry ? 'entry' : document === timed ? 'closure' : 'replan',
    key: document === regular ? 'close-replan' : document.bindings.cycleId,
    cycle_id: document.bindings.cycleId,
    decision_hash: document.contentHash,
    document_json: JSON.stringify(document),
    created_at: new Date(document.createdAt),
  }))
  const refs = decisions.map(({ document_json: _documentJson, ...ref }) => ref)
  const orders = documents.map((document) => {
    const [intent] = document.targetPlan.intentTargets
    if (intent === undefined) throw new Error('Expected a planned intent')
    return {
      id: document === entry ? 'entry-order' : document === timed ? 'timed-order' : 'regular-order',
      entryId: null,
      parentId: null,
      symbol,
      side: intent.side,
      type: intent.orderType,
      status: document === timed ? OrderStatus.Canceled : OrderStatus.Filled,
      quantityAtoms: intent.quantityAtoms,
      limitMicros: document.deltaRisk[0]?.limitPriceMicros,
      stopMicros: null,
      exitReferenceMicros: null,
      openedAt: document.createdAt,
      terminalAt: new Date(Date.parse(document.createdAt) + 1_000).toISOString(),
      protective: false,
      intentId: document.orderedIntentIds[0],
      strategyDecisionHash: intent.decisionHash,
      protectionEntryHash: null,
      intentCreatedAt: null,
      canceledObservedAt: null,
    }
  })
  const fills = orders.map(({ id, side, terminalAt, quantityAtoms }) => ({
    id: `${id}-fill`,
    orderId: id,
    symbol,
    side,
    at: terminalAt,
    quantityAtoms: id === 'timed-order' ? String(partialFillAtoms) : quantityAtoms,
    priceAtoms: id === 'entry-order' ? '271080000000' : id === 'timed-order' ? '275907588000' : '276027600000',
    feeMicros: '0',
    realizedMicros: null,
    observedAt: date + 'T17:40:00.000123Z',
    availableAt: date + 'T17:40:00.000123Z',
  }))
  const quote = {
    symbol,
    at: `${date}T15:02:02.000000001Z`,
    ingestedAt: `${date}T15:02:02.000000002Z`,
    feed: 'iex' as const,
    bidMicros: '271080000',
    askMicros: '271090000',
    bidShares: 100,
    askShares: 100,
  }
  const observations = Array.from({ length: 17 }, (_, index) => `obs-${index + 1}`)
  let marketReads = 0
  const tick = {
    entryId: entry.orderedIntentIds[0],
    symbol,
    side: 'BUY' as const,
    observedAt: `${date}T15:02:01.999Z`,
    eventAt: `${date}T15:02:01.998000001Z`,
    ingestedAt: `${date}T15:02:01.998000002Z`,
    priceMicros: '271080000',
    displayedShares: 100,
  }
  const controllerPage = 2048
  const controllerRefs = Array.from({ length: controllerPage + 1 }, (_, index) => ({
    id: String(index + 1),
    version: '1',
  }))
  const receipt = {
    id: 'live-fixture:receipt',
    at: `${date}T15:02:02.000Z`,
    noAdmissibleCut: false,
    closeMarketDataUnavailable: false,
    closeWindowExpired: false,
  }
  const sql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray, ...values: readonly unknown[]) => {
        const statement = parts.join('?').trimStart()
        if (isSnapshotSetup(statement)) return Effect.succeed([])
        if (statement.includes('FROM authority_generations')) return Effect.succeed([])
        if (statement.includes('FROM live_capital_grants')) return Effect.succeed([{ key: 'live-fixture' }])
        if (statement.startsWith('WITH bounds'))
          return Effect.succeed([
            {
              startAt: new Date(`${date}T05:00:00.000Z`),
              endAt: new Date(`${date}T23:00:00.000Z`),
            },
          ])
        if (statement.startsWith('WITH cycles')) return Effect.succeed(refs)
        if (statement.includes('AS document_json')) {
          expect(values).toEqual([[entry.bindings.cycleId], [timed.bindings.cycleId], ['close-replan']])
          return Effect.succeed(decisions)
        }
        if (statement.includes('count(*)::integer AS count FROM broker_events')) return Effect.succeed([{ count: 0 }])
        if (statement.includes('FROM fills f JOIN broker_events')) {
          expect(statement).toContain('greatest(r.recorded_at,e.observed_at)')
          return Effect.succeed(fills)
        }
        if (statement.startsWith('WITH history')) return Effect.succeed(orders)
        if (statement.includes('SELECT observation_id::text AS id')) return Effect.succeed(controllerRefs)
        if (statement.startsWith('WITH projected')) {
          const ids = values.find((value) => Array.isArray(value))
          if (!Array.isArray(ids)) return Effect.die('Expected a bounded controller batch')
          const page = ids[0] === '1' ? controllerRefs.slice(0, controllerPage) : controllerRefs.slice(controllerPage)
          expect(ids).toEqual(page.map(({ id }) => id))
          return Effect.succeed(
            page.map((observation) => ({
              ...receipt,
              observation,
              expectedSession: null,
              inWindow: observation.id !== String(controllerPage + 1),
              id: observation.id === String(controllerPage) ? 'live-fixture:other' : receipt.id,
              // The late copy on the second page supersedes the malformed receipt.
              originEvidence: null,
              positionEvidence:
                observation.id === String(controllerPage)
                  ? { result: 'SUCCESS', observedAt: receipt.at, positionMarks: [tick] }
                  : { result: 'SUCCESS', observedAt: receipt.at, positionMarks: null },
            })),
          )
        }
        if (statement.includes('SELECT o.content_hash AS key'))
          return Effect.succeed(observations.map((key) => ({ key })))
        if (statement.includes('count(*)::integer AS count FROM intraday_candidate_observations'))
          return Effect.succeed([{ count: Array.isArray(values[0]) ? values[0].length : 0 }])
        if (statement.includes("'{rows,quotes}'")) {
          expect(values[0]).toEqual(marketReads++ === 0 ? observations.slice(0, 16) : observations.slice(16))
          expect(statement).toContain(`raw->>'ingested_at' AS "ingestedAt"`)
          // A later archive copy of the same quote cannot move its first availability.
          return Effect.succeed([marketReads === 1 ? quote : { ...quote, ingestedAt: `${date}T15:02:02.000000003Z` }])
        }
        if (
          statement.includes('FROM intraday_alpha_baseline_preparations') ||
          statement.includes('FROM intents') ||
          statement.startsWith('WITH movements') ||
          statement.includes('FROM account_snapshots') ||
          statement.includes('FROM reconciliations') ||
          statement.includes('FROM broker_fee_accounting') ||
          statement.includes("'{rows,bars}'")
        )
          return Effect.succeed([])
        return Effect.die(`Unexpected audit query: ${statement}`)
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )
  const { input, clocks } = await Effect.runPromise(
    readTimedProfitability(sql, accountId, [date], BrokerEnvironment.Live),
  )
  const evidence = Result.getOrThrow(decodeAuditInput(input))
  expect(clocks.get(date)?.available.get(fills[0]!.id)).toBe(fills[0]!.availableAt)
  expect(clocks.get(date)?.positionMarks).toEqual([tick])
  expect(evidence.sessions[0]!.fills[0]).not.toHaveProperty('availableAt')
  expect(evidence.sessions[0]!.fills[0]).not.toHaveProperty('observedAt')
  expect(evidence.sessions[0]!.orders[0]).not.toHaveProperty('canceledObservedAt')
  expect(evidence.sessions[0]!.orders[0]).not.toHaveProperty('intentCreatedAt')
  expect(evidence.sessions[0]).not.toHaveProperty('exitTiming')
  expect(marketReads).toBe(2)
  expect(evidence.sessions[0]?.unverifiedDecisions).toBe(0)
  expect(evidence.sessions[0]?.controller).toEqual([{ ...receipt, id: 'live-fixture:other' }])
  expect(evidence.sessions[0]?.market.quotes).toEqual([quote])
  expect(evidence.sessions[0]?.orders.map(({ exitReferenceMicros }) => exitReferenceMicros)).toEqual([
    null,
    '275880000',
    '276000000',
  ])
  expect(analyzeProfitability(evidence).sessions[0]?.metrics).toMatchObject({
    roundTrip: { samples: 1, meanBps: 1 },
    unmeasuredRoundTrips: 0,
  })
})

const readQuietSession = (
  queries: string[],
  rows: readonly { expectedSession?: unknown; id?: string; at?: string; positionEvidence?: unknown }[],
) => {
  const date = '2026-12-10'
  const sql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray, ...values: readonly unknown[]) => {
        const statement = parts.join('?').trimStart()
        queries.push(statement)
        if (isSnapshotSetup(statement)) return Effect.succeed([])
        if (statement.includes('FROM authority_generations')) return Effect.succeed([{ key: 'paper-fixture' }])
        if (statement.startsWith('WITH bounds'))
          return Effect.succeed([
            {
              startAt: new Date(`${date}T05:00:00.000Z`),
              endAt: new Date('2026-12-11T05:00:00.000Z'),
            },
          ])
        if (statement.startsWith('WITH cycles')) return Effect.succeed([])
        if (statement.includes('count(*)::integer AS count FROM broker_events')) return Effect.succeed([{ count: 0 }])
        if (statement.startsWith('WITH retained')) {
          expect(values[3]).toEqual(['paper-fixture'])
          return Effect.succeed(rows.map((_, i) => ({ id: String(i), version: '1' })))
        }
        if (statement.startsWith('WITH projected')) {
          expect(values[0]).toBe(date)
          return Effect.succeed(
            rows.map((row, i) => ({
              observation: { id: String(i), version: '1' },
              id: row.id ?? null,
              at: row.at ?? null,
              expectedSession: row.expectedSession ?? null,
              positionEvidence: row.positionEvidence ?? null,
              originEvidence: null,
              inWindow: row.at !== undefined,
              noAdmissibleCut: false,
              closeMarketDataUnavailable: false,
              closeWindowExpired: false,
            })),
          )
        }
        return Effect.succeed([])
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )
  return readTimedProfitability(sql, 'paper-account', [date], BrokerEnvironment.Sandbox)
}

test('binds the first exit trigger only to its exact verified release and canceled child', () => {
  const start = '2026-12-28T05:00:00.000Z'
  const origin = {
    strategyProtocolHash: 'b'.repeat(64),
    entryDecisionHash: 'c'.repeat(64),
    entryId: 'a'.repeat(64),
    parentId: 'parent',
    brokerOrderId: 'leg',
    symbol: 'SMH',
    reason: JevExitReason.XenonPhaseClose,
    observedAt: '2026-12-28T20:00:00.298Z',
    requestedAt: '2026-12-28T20:00:00.475Z',
    acceptedAt: '2026-12-28T20:00:01.178Z',
  }
  const pass = {
    result: 'SUCCESS',
    outcome: 'RECOVERED',
    recoveryAction: 'WAITING',
    waitReason: 'POST_MUTATION_RECONCILIATION',
    observedAt: origin.acceptedAt,
    protectionReleaseCycleId: 'e'.repeat(64),
    protectionExitOrigin: origin,
  }
  const plan = {
    entryId: origin.entryId,
    parentId: origin.parentId,
    exitRequestedAt: origin.requestedAt,
    triggerReason: 'UNAVAILABLE',
    ordersObservedAt: '2026-12-28T20:01:49.892Z',
    planObservedAt: '2026-12-28T20:01:56.771Z',
    maximumHoldDueAt: '2026-12-28T20:03:10.000Z',
    intentCreatedAt: '2026-12-28T20:01:58.000Z',
  } as const
  const releases = new Map([
    [
      'close',
      {
        ...plan,
        cycleId: pass.protectionReleaseCycleId,
        entryHash: origin.entryDecisionHash,
        symbol: origin.symbol,
        strategyProtocolHash: origin.strategyProtocolHash,
      },
    ],
  ])
  const child = {
    id: origin.brokerOrderId,
    entryId: origin.entryId,
    parentId: origin.parentId,
    symbol: origin.symbol,
    side: OrderSide.Sell,
    status: OrderStatus.Canceled,
    type: OrderType.Limit,
    quantityAtoms: '1000000000',
    limitMicros: '123000000',
    stopMicros: null,
    exitReferenceMicros: null,
    openedAt: '2026-12-28T19:30:00.000Z',
    terminalAt: '2026-12-28T20:00:00.676Z',
    protective: true,
  }
  const fill = {
    id: 'fill',
    orderId: origin.parentId,
    symbol: origin.symbol,
    side: OrderSide.Buy,
    at: child.openedAt,
    quantityAtoms: child.quantityAtoms,
    priceAtoms: '121000000000',
    feeMicros: '0',
    realizedMicros: null,
  }
  const read = (passes: unknown[], orders = [child], fills = [fill], at = origin.acceptedAt) =>
    bindReleaseOrigins(
      releases,
      passes.map((originEvidence) => ({ at, originEvidence })),
      start,
      orders,
      fills,
    ).get('close')
  const matched = {
    ...plan,
    triggerReason: origin.reason,
    triggerObservedAt: origin.observedAt,
    cancelAcceptedAt: origin.acceptedAt,
  }
  expect(read([pass, pass])).toEqual(matched)
  expect(read([])).toEqual(plan)
  expect(read([pass], [], [fill])).toEqual(plan)
  expect(read([pass], [{ ...child, terminalAt: origin.observedAt }])).toEqual(plan)
  expect(read([pass], [child], [{ ...fill, at: '2026-12-28T20:00:00.298000001Z' }])).toEqual(plan)
  expect(read([pass], [child], [fill], origin.requestedAt)).toEqual(plan)
  expect(read([{ ...pass, protectionReleaseCycleId: 'd'.repeat(64) }])).toEqual(plan)
  const change = (patch: object) => ({ ...pass, protectionExitOrigin: { ...origin, ...patch } })
  expect(read([pass, change({ entryId: 'd'.repeat(64) })])).toEqual(matched)
  expect(read([pass, change({ reason: JevExitReason.MaximumHold }), pass])).toEqual(plan)
  for (const patch of [
    { strategyProtocolHash: 'e'.repeat(64) },
    { entryDecisionHash: 'f'.repeat(64) },
    { entryId: '1'.repeat(64) },
    { symbol: 'QQQ' },
    { brokerOrderId: 'other' },
    { parentId: 'other' },
    { requestedAt: origin.observedAt },
    { observedAt: '2026-12-28T04:59:59.999Z' },
    { reason: JevExitReason.ProfitTarget },
    { unexpected: true },
  ])
    expect(read([change(patch)])).toEqual(plan)
})

test('retained Jev marks use the existing controller page and cannot affect the sealed audit', async () => {
  const date = '2026-12-10'
  const at = `${date}T15:01:01.000Z`
  const observedAt = `${date}T15:01:00.999Z`
  const tick = {
    entryId: 'a'.repeat(64),
    symbol: 'AAPL',
    side: 'BUY' as const,
    observedAt,
    eventAt: `${date}T15:01:00.998000001Z`,
    ingestedAt: `${date}T15:01:00.998000002Z`,
    priceMicros: '100000000',
    displayedShares: 10,
  }
  const sibling = { ...tick, entryId: 'b'.repeat(64), symbol: 'MSFT', side: 'SELL' as const }
  const pass = { result: 'SUCCESS', observedAt: at, positionMarks: [tick, sibling] }
  const read = async (first: unknown, second: unknown) => {
    const queries: string[] = []
    const { input, clocks } = await Effect.runPromise(
      readQuietSession(queries, [
        { id: 'paper-fixture:1', at, positionEvidence: first },
        { id: 'paper-fixture:2', at, positionEvidence: second },
      ]),
    )
    expect(queries.filter((q) => q.startsWith('WITH projected'))).toHaveLength(1)
    return { input: Result.getOrThrow(decodeAuditInput(input)), marks: clocks.get(date)?.positionMarks }
  }
  const missing = await read(null, null)
  expect(missing.marks).toBeUndefined()
  const later = { ...tick, observedAt: at }
  expect(await read(pass, { ...pass, positionMarks: [tick] })).toEqual({
    input: missing.input,
    marks: [tick, sibling],
  })
  expect(await read({ ...pass, positionMarks: [later] }, pass)).toEqual({
    input: missing.input,
    marks: [tick, sibling, later],
  })
  for (const invalid of [
    { ...pass, result: 'FAILURE' },
    { ...pass, observedAt: `${date}T15:01:01.001Z` },
    { ...pass, observedAt: `${date}T15:01:00.998Z` },
    { ...pass, positionMarks: null },
    { ...pass, positionMarks: [] },
    { ...pass, positionMarks: [tick, tick] },
    { ...pass, positionMarks: [{ ...tick, priceMicros: '100000001' }] },
    { ...pass, positionMarks: [{ ...tick, oppositePriceMicros: '99999999' }] },
    { ...pass, positionMarks: [{ ...tick, displayedShares: 0 }] },
    { ...pass, positionMarks: [{ ...tick, ingestedAt: `${date}T15:01:00.999000001Z` }] },
    { ...pass, positionMarks: [{ ...tick, eventAt: `${date}T04:59:59.999999999Z` }] },
  ])
    expect(await read(pass, invalid)).toEqual({ input: missing.input, marks: null })
})

test('a prior schedule alone can expose a silent session and conflicting schedules fail the audit', async () => {
  const expectedSession = {
    date: '2026-12-10',
    submissionOpenAt: '2026-12-10T14:30:00.000Z',
    firstObservationAt: '2026-12-10T14:31:02.000Z',
    submissionCutoffAt: '2026-12-10T20:55:00.000Z',
  }
  const evidence = Result.getOrThrow(
    decodeAuditInput((await Effect.runPromise(readQuietSession([], [{ expectedSession }]))).input),
  )
  expect(evidence.sessions[0]).toMatchObject({ calendar: null, expectedSession, controller: [] })
  expect(analyzeProfitability(evidence).sessions[0]?.alerts).toContain('NO_SESSION_CONTROLLER_PASSES')
  const conflict = { ...expectedSession, submissionCutoffAt: '2026-12-10T17:55:00.000Z' }
  const error = await Effect.runPromise(
    Effect.flip(readQuietSession([], [{ expectedSession }, { expectedSession: conflict }])),
  )
  expect(error).toMatchObject({ _tag: 'AuditScopeError', message: 'Conflicting controller schedules for 2026-12-10' })
})

test('readDecisionRefs samples distinct NO_TRADE protocols not covered by actionable cycles', async () => {
  const queries: string[] = []
  await Effect.runPromise(readQuietSession(queries, []))
  const decisionRefQuery = queries.find((statement) => statement.startsWith('WITH cycles'))
  expect(decisionRefQuery).toBeDefined()
  expect(decisionRefQuery).toContain("WHERE c.state<>'NO_TRADE'")
  expect(decisionRefQuery).toContain('no_trade_protocols AS')
  expect(decisionRefQuery).toContain('DISTINCT ON (c.strategy_protocol_hash)')
  expect(decisionRefQuery).toContain("WHERE c.state='NO_TRADE'")
  expect(decisionRefQuery).toContain(
    'AND c.strategy_protocol_hash NOT IN (SELECT strategy_protocol_hash FROM actionable_entries)',
  )
})

test('reconciliationCut exempts only post-reconciliation precision-equivalent order re-observations', async () => {
  const queries: string[] = []
  await Effect.runPromise(readQuietSession(queries, []))
  const cutQuery = queries.find((statement) => statement.includes('AS "coversActivity"'))
  expect(cutQuery).toBeDefined()
  expect(cutQuery).toContain("e.event_kind='ORDER' AND e.observed_at>r.reconciled_at AND NOT EXISTS")
  expect(cutQuery).toContain("right(late_o.broker_updated_at, 4)='000Z'")
  expect(cutQuery).toContain("right(prior_o.broker_updated_at, 4)<>'000Z'")
  expect(cutQuery).toContain('prior_o.broker_updated_at::timestamptz=late_o.broker_updated_at::timestamptz')
  expect(cutQuery).toContain('prior_o.status=late_o.status')
})

test('readMarket normalizes bar event_at to UTC milliseconds without truncating Z timestamps', async () => {
  const date = '2026-12-10'
  const queries: string[] = []
  const sql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray) => {
        const statement = parts.join('?').trimStart()
        queries.push(statement)
        if (statement.includes('FROM authority_generations')) return Effect.succeed([{ key: 'paper-fixture' }])
        if (statement.startsWith('WITH bounds'))
          return Effect.succeed([
            { startAt: new Date(`${date}T05:00:00.000Z`), endAt: new Date('2026-12-11T05:00:00.000Z') },
          ])
        if (statement.startsWith('WITH cycles')) return Effect.succeed([])
        if (statement.includes('count(*)::integer AS count FROM broker_events')) return Effect.succeed([{ count: 0 }])
        if (statement.includes('FROM autonomous_cycles c JOIN intraday_candidate_observations'))
          return Effect.succeed([{ key: 'obs-1' }])
        if (statement.includes('FROM intraday_candidate_observations') && statement.includes('AS count'))
          return Effect.succeed([{ count: 1 }])
        if (statement.includes("'{rows,bars}'"))
          return Effect.succeed([
            { symbol: 'QQQ', at: '2026-12-10T14:30:00.000Z', feed: 'iex', closeMicros: '500000000' },
            { symbol: 'QQQ', at: '2026-12-10T14:30:00.000Z', feed: 'sip', closeMicros: '500050000' },
          ])
        return Effect.succeed([])
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )
  const evidence = Result.getOrThrow(
    decodeAuditInput(
      await Effect.runPromise(readProfitability(sql, 'paper-account', [date], BrokerEnvironment.Sandbox)),
    ),
  )
  const barQuery = queries.find((statement) => statement.includes("'{rows,bars}'"))
  expect(barQuery).toBeDefined()
  expect(barQuery).toContain(
    `to_char((raw->>'event_at')::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`,
  )
  expect(barQuery).not.toContain("substring(raw->>'event_at',1,23)||'Z'")
  expect(evidence.sessions[0]?.market.bars).toEqual([
    { symbol: 'QQQ', at: '2026-12-10T14:30:00.000Z', feed: 'iex', closeMicros: '500000000' },
    { symbol: 'QQQ', at: '2026-12-10T14:30:00.000Z', feed: 'sip', closeMicros: '500050000' },
  ])
})

test('extracts JEV_V58 xenonTag, barCloseAt, decidedAt, submitStartedAt, and brokerAckAt', async () => {
  const account = 'paper-fixture'
  const document = await Effect.runPromise(
    makePersistenceDocumentFixture(account, 1, false, candidateJevProtocolV58Document),
  )
  const target = document.strategyDecision
  if (target?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Expected a native Jev entry fixture')
  const [leg] = document.targetPlan.intentTargets
  if (leg === undefined) throw new Error('Expected a planned entry leg')
  const exitPlan = target.exitPolicy.plans[leg.symbol]
  const expectedTag =
    exitPlan !== undefined && 'setup' in exitPlan.levels.source && exitPlan.levels.source.setup === 'XENON_V2D'
      ? exitPlan.levels.source.tag
      : undefined
  const date = target.sessionDate
  const intentId = document.orderedIntentIds[0]!
  const ref = {
    source: 'entry',
    key: document.bindings.cycleId,
    cycle_id: document.bindings.cycleId,
    decision_hash: document.contentHash,
    created_at: new Date(document.createdAt),
  }
  const sql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray) => {
        const query = parts.join('?').trimStart()
        if (query.includes('FROM authority_generations')) return Effect.succeed([{ key: 'paper-fixture' }])
        if (query.startsWith('WITH bounds'))
          return Effect.succeed([
            { startAt: new Date(`${date}T04:00:00.000Z`), endAt: new Date(`${date}T23:00:00.000Z`) },
          ])
        if (query.startsWith('WITH cycles')) return Effect.succeed([ref])
        if (query.includes('AS document_json'))
          return Effect.succeed([{ ...ref, document_json: JSON.stringify(document) }])
        if (query.includes('count(*)::integer AS count FROM broker_events')) return Effect.succeed([{ count: 0 }])
        if (query.includes('WITH history AS MATERIALIZED'))
          return Effect.succeed([
            {
              id: 'ord-v58-1',
              parentId: null,
              symbol: leg.symbol,
              side: leg.side,
              type: 'LIMIT',
              status: 'FILLED',
              quantityAtoms: leg.quantityAtoms,
              limitMicros: '100000000',
              stopMicros: null,
              exitReferenceMicros: null,
              entryId: null,
              openedAt: `${date}T14:32:00.900000Z`,
              submitStartedAt: `${date}T14:32:00.600000Z`,
              brokerAckAt: `${date}T14:32:00.900000Z`,
              terminalAt: `${date}T14:32:01.200000Z`,
              protective: false,
              intentId,
              strategyDecisionHash: document.bindings.strategyDecisionHash,
              protectionEntryHash: null,
              intentCreatedAt: null,
              canceledObservedAt: null,
            },
          ])
        return Effect.succeed([])
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )
  const { input } = await Effect.runPromise(readTimedProfitability(sql, account, [date], BrokerEnvironment.Sandbox))
  const evidence = Result.getOrThrow(decodeAuditInput(input))
  expect(evidence.sessions[0]?.entries[0]).toMatchObject({
    id: intentId,
    sleeve: 'JEV_V58',
    riskExpiresAt: document.deltaRisk[0]!.evaluation.decision.expiresAt,
    decidedAt: target.decidedAt,
    ...(expectedTag === undefined ? {} : { xenonTag: expectedTag }),
  })
  expect(evidence.sessions[0]?.entries[0]?.barCloseAt).toBeDefined()
  expect(evidence.sessions[0]?.orders[0]).toMatchObject({
    id: 'ord-v58-1',
    submitStartedAt: `${date}T14:32:00.600000Z`,
    brokerAckAt: `${date}T14:32:00.900000Z`,
  })
})

test('extracts JEV_V59 jevEvaluations and classifies JEV_VETO and BASKET_UNPAIRED skips across NO_TRADE decisions', async () => {
  const { makeV59Response, v59SessionFixture } = await import('@/src/jev/v59-xenon-cutover.test-support')
  const { buildV59XenonJevRequestFromEntryInput } = await import('@/src/jev/v59-xenon-candidate-request')
  const { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } =
    await import('@/src/jev/batch')
  const { prepareJevTradingSignalBatch } = await import('@/src/jev/trading-signals')
  const { makeJevEvaluationReceipt, JevOutcome } = await import('@/src/jev/evidence')
  const { makeJevResolution, JevResolutionStatus } = await import('@/src/jev/resolution')
  const { flatJevPortfolioAt, nativeJevCycleDraft, nativeJevMarketInputs } =
    await import('@/src/jev/native.test-support')
  const { makeJevObservation, ownJevObservation } = await import('@/src/jev/observation')
  const { JevPurpose } = await import('@/src/jev/portfolio')
  const { candidateJevProtocolV59Document } = await import('@/src/jev/protocol')
  const { makeIntradayMomentumTestSnapshot } = await import('@/src/strategy/intraday-momentum/test-support')
  const { streamingFixtureFromRaw, streamingFixtureRequest } = await import('@/src/testing/streaming-market-fixture')
  const { canonicalHashV1Result } = await import('@/src/hash')
  const { decideJevEntry } = await import('@/src/jev/decision')
  const { matchedCommittedDecisionFixture } = await import('@/src/intraday-replay/matched-entry.test-support')

  const date = '2026-09-04'
  const open = Date.parse(`${date}T13:30:00Z`)
  const observedAt = new Date(open + 121_000).toISOString()
  const portfolio = Result.getOrThrow(flatJevPortfolioAt(observedAt))
  const account = portfolio.brokerState.account.accountId
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV59Document)
  const values = (n: number) => Object.fromEntries(query.candidateSymbols.map((s) => [s, n]))
  const raw = makeIntradayMomentumTestSnapshot(protocol, query, values(0.002), 100, values(1000))
  const { snapshot } = streamingFixtureFromRaw(
    { ...raw, bars: raw.bars.map((bar) => ({ ...bar, close: 100.2, volume: 5000 })) },
    query,
  )
  const draft = nativeJevCycleDraft(protocol, streamingFixtureRequest().calendar, account, 'a'.repeat(64))
  const obs = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      ...v59SessionFixture(query.candidateSymbols, account, observedAt, open, true),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(obs.payload))
  const expiresAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString()
  const prepared = Result.getOrThrow(prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8))
  const requestedIndices = prepared.plan.candidates
    .map((c, idx) => (c.status === JevCandidatePlanStatus.Requested ? idx : -1))
    .filter((idx) => idx >= 0)
  expect(requestedIndices.length).toBeGreaterThanOrEqual(2)

  const candidates = prepared.plan.candidates.map((candidate, idx) => {
    if (candidate.status === JevCandidatePlanStatus.Excluded) {
      return { status: JevCandidateResultStatus.Excluded, symbol: candidate.symbol }
    }
    const req = candidate.request
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
    const v59Req = built.jevRequest as Parameters<typeof makeV59Response>[0]
    const startedAt = new Date(Date.parse(observedAt) + 10).toISOString()
    const completedAt = new Date(Date.parse(observedAt) + 100).toISOString()
    const handoffMaterial = {
      schemaVersion: 'bayn.entry-handoff.v6' as const,
      requestId: req.requestId,
      inputHash: req.requestHash,
      visualRequestHash: built.chartHash,
      recordedAt: startedAt,
      disposition: { status: 'READY' as const, jevRequest: v59Req, jevRequestHash: built.jevRequestHash },
    }
    const handoff = { ...handoffMaterial, handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)) }
    const v59Resp =
      idx === requestedIndices[0] ? makeV59Response(v59Req, { exhaustionChase: 0.9 }) : makeV59Response(v59Req)
    const jev = {
      status: 'RECEIVED' as const,
      inference: {
        requestHash: built.jevRequestHash,
        responseHash: Result.getOrThrow(canonicalHashV1Result(v59Resp)),
        startedAt,
        completedAt,
        response: v59Resp,
      },
    }
    const receipt = Result.getOrThrow(
      makeJevEvaluationReceipt(req, {
        schemaVersion: 'bayn.jev-evaluation-receipt.v3',
        requestId: req.requestId,
        startedAt,
        completedAt,
        outcome: {
          status: JevOutcome.Completed,
          completion: {
            handoff,
            completedAt,
            jev,
          },
        },
      }),
    )
    const resolution = Result.getOrThrow(
      makeJevResolution(req, receipt, {
        schemaVersion: 'bayn.jev-evaluation-resolution.v1',
        requestId: req.requestId,
        status: JevResolutionStatus.Recorded,
        receiptHash: receipt.receiptHash,
      }),
    )
    return {
      status: JevCandidateResultStatus.Resolved,
      symbol: candidate.symbol,
      requestId: req.requestId,
      receipt,
      resolution,
    }
  })
  const decidedAt = new Date(Date.parse(observedAt) + 200).toISOString()
  const batchResult = Result.getOrThrow(
    makeJevBatchResult(prepared.plan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: prepared.plan.batchId,
      completedAt: decidedAt,
      candidates,
    }),
  )
  const evidenceObj = { observation: obs.payload, batchPlan: prepared.plan, batchResult, decidedAt }
  const target = Result.getOrThrow(decideJevEntry(evidenceObj))
  expect(target.selectedSymbols).toEqual([])
  const document = await Effect.runPromise(
    matchedCommittedDecisionFixture(
      { observation: obs, snapshot, portfolio, protocol, draft },
      evidenceObj,
      '100000000000',
      snapshot,
      3,
      1,
    ),
  )
  const ref = {
    source: 'entry',
    key: document.bindings.cycleId,
    cycle_id: document.bindings.cycleId,
    decision_hash: document.contentHash,
    created_at: new Date(document.createdAt),
  }
  const sql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray) => {
        const q = parts.join('?').trimStart()
        if (q.includes('FROM authority_generations')) return Effect.succeed([{ key: 'paper-fixture' }])
        if (q.startsWith('WITH bounds'))
          return Effect.succeed([
            { startAt: new Date(`${date}T04:00:00.000Z`), endAt: new Date(`${date}T23:00:00.000Z`) },
          ])
        if (q.startsWith('WITH cycles')) return Effect.succeed([ref])
        if (q.includes('AS document_json')) return Effect.succeed([{ ...ref, document_json: JSON.stringify(document) }])
        if (q.includes('count(*)::integer AS count FROM broker_events')) return Effect.succeed([{ count: 0 }])
        return Effect.succeed([])
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )
  const { input } = await Effect.runPromise(readTimedProfitability(sql, account, [date], BrokerEnvironment.Sandbox))
  const decoded = Result.getOrThrow(decodeAuditInput(input))
  const s = decoded.sessions[0]!
  expect(s.jevEvaluations?.length).toBeGreaterThanOrEqual(2)
  expect(
    s.jevEvaluations?.some(
      (e) => e.usable && !e.activeAdmitted && e.activeReason === 'RED_FLAG_VETO' && e.basketDroppedReason === null,
    ),
  ).toBe(true)
  expect(s.jevEvaluations?.some((e) => e.usable && e.activeAdmitted && e.basketDroppedReason !== null)).toBe(true)
  const skipReasons = new Set((s.skippedEntries ?? []).map((sk) => sk.reason))
  expect(
    skipReasons.has(
      'JEV_VETO' as typeof s.skippedEntries extends readonly (infer T)[] | undefined
        ? T extends { reason: infer R }
          ? R
          : never
        : never,
    ),
  ).toBe(true)
  expect(
    skipReasons.has(
      'BASKET_UNPAIRED' as typeof s.skippedEntries extends readonly (infer T)[] | undefined
        ? T extends { reason: infer R }
          ? R
          : never
        : never,
    ),
  ).toBe(true)
})

test('replays sequential JEV_V59 decisions through live-profitability audit and records riskRemainingAtSubmitStartMs', async () => {
  const { makeV59Response, v59SessionFixture } = await import('@/src/jev/v59-xenon-cutover.test-support')
  const { buildV59XenonJevRequestFromEntryInput } = await import('@/src/jev/v59-xenon-candidate-request')
  const { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } =
    await import('@/src/jev/batch')
  const { prepareJevTradingSignalBatch } = await import('@/src/jev/trading-signals')
  const { makeJevEvaluationReceipt, JevOutcome } = await import('@/src/jev/evidence')
  const { makeJevResolution, JevResolutionStatus } = await import('@/src/jev/resolution')
  const { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } =
    await import('@/src/jev/native.test-support')
  const { makeJevObservation, ownJevObservation } = await import('@/src/jev/observation')
  const { JevPurpose } = await import('@/src/jev/portfolio')
  const { candidateJevProtocolV59Document } = await import('@/src/jev/protocol')
  const { makeIntradayMomentumTestSnapshot } = await import('@/src/strategy/intraday-momentum/test-support')
  const { streamingFixtureFromRaw, streamingFixtureRequest } = await import('@/src/testing/streaming-market-fixture')
  const { canonicalHashV1Result } = await import('@/src/hash')
  const { decideJevEntry } = await import('@/src/jev/decision')
  const { originatingXenonDecisionMinute } = await import('@/src/jev/xenon-signals')
  const { matchedCommittedDecisionFixture } = await import('@/src/intraday-replay/matched-entry.test-support')
  const { AuditReceipt } = await import('@/tools/reports/scorecard/multi-horizon-scorecard-receipts')
  const { strictParseOptions } = await import('@/src/schemas')
  const { regularEquitySessions } = await import('@/src/market-hours')
  const { OrderType } = await import('@/src/execution/contracts')
  const { jevPricingQuery } = await import('@/src/jev/runtime')

  const { calendar, sessionDate: date } = streamingFixtureRequest()
  const openMs = Date.parse(regularEquitySessions(calendar).find((entry) => entry.date === date)!.openAt)
  const buildDecision = async (minute: number, cycleBindingId: string, filledSymbol?: string) => {
    const document = candidateJevProtocolV59Document
    const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
    const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
    const portfolio = xenonOpeningPortfolioAt(
      observedAt,
      filledSymbol === undefined ? undefined : { filledSymbol, filledSide: 'LONG' },
    )
    const account = portfolio.brokerState.account.accountId
    const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
    const values = (n: number) => Object.fromEntries(query.candidateSymbols.map((sym) => [sym, n]))
    const raw = makeIntradayMomentumTestSnapshot(protocol, query, values(0.002), 100, values(1_000))
    const { snapshot } = streamingFixtureFromRaw(
      {
        ...raw,
        trades: [
          ...raw.trades.map((trade) => ({
            ...trade,
            eventAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
            ingestedAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
          })),
          ...raw.trades.map((trade) => ({
            ...trade,
            sourceOffset: String(Number(trade.sourceOffset) + raw.trades.length),
          })),
        ],
        bars: raw.bars.map((bar) => ({
          ...bar,
          close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : 100.2,
        })),
      },
      query,
    )
    const { xenonHistory, equityShortEligibility } = v59SessionFixture(
      query.candidateSymbols,
      account,
      observedAt,
      openMs,
      true,
      true,
    )
    const draft = nativeJevCycleDraft(protocol, calendar, account, cycleBindingId)
    const obs = Result.getOrThrow(
      makeJevObservation({
        cycleId: draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        xenonHistory,
        equityShortEligibility,
        ...(filledSymbol === undefined ? {} : { xenonFilledSymbols: [filledSymbol] }),
      }),
    )
    const owned = Result.getOrThrow(ownJevObservation(obs.payload))
    const expiresAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString()
    const prepared = Result.getOrThrow(prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8))
    const candidates = prepared.plan.candidates.map((candidate) => {
      if (candidate.status === JevCandidatePlanStatus.Excluded) {
        return { status: JevCandidateResultStatus.Excluded, symbol: candidate.symbol }
      }
      const req = candidate.request
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
      const v59Req = built.jevRequest as Parameters<typeof makeV59Response>[0]
      const startedAt = new Date(Date.parse(observedAt) + 10).toISOString()
      const completedAt = new Date(Date.parse(observedAt) + 100).toISOString()
      const handoffMaterial = {
        schemaVersion: 'bayn.entry-handoff.v6' as const,
        requestId: req.requestId,
        inputHash: req.requestHash,
        visualRequestHash: built.chartHash,
        recordedAt: startedAt,
        disposition: { status: 'READY' as const, jevRequest: v59Req, jevRequestHash: built.jevRequestHash },
      }
      const handoff = { ...handoffMaterial, handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)) }
      const v59Resp = makeV59Response(v59Req)
      const jev = {
        status: 'RECEIVED' as const,
        inference: {
          requestHash: built.jevRequestHash,
          responseHash: Result.getOrThrow(canonicalHashV1Result(v59Resp)),
          startedAt,
          completedAt,
          response: v59Resp,
        },
      }
      const receipt = Result.getOrThrow(
        makeJevEvaluationReceipt(req, {
          schemaVersion: 'bayn.jev-evaluation-receipt.v3',
          requestId: req.requestId,
          startedAt,
          completedAt,
          outcome: { status: JevOutcome.Completed, completion: { handoff, completedAt, jev } },
        }),
      )
      const resolution = Result.getOrThrow(
        makeJevResolution(req, receipt, {
          schemaVersion: 'bayn.jev-evaluation-resolution.v1',
          requestId: req.requestId,
          status: JevResolutionStatus.Recorded,
          receiptHash: receipt.receiptHash,
        }),
      )
      return {
        status: JevCandidateResultStatus.Resolved,
        symbol: candidate.symbol,
        requestId: req.requestId,
        receipt,
        resolution,
      }
    })
    const decidedAt = new Date(Date.parse(observedAt) + 200).toISOString()
    const batchResult = Result.getOrThrow(
      makeJevBatchResult(prepared.plan, {
        schemaVersion: 'bayn.jev-batch-result.v1',
        batchId: prepared.plan.batchId,
        completedAt: decidedAt,
        candidates,
      }),
    )
    const evidenceObj = { observation: obs.payload, batchPlan: prepared.plan, batchResult, decidedAt }
    const target = Result.getOrThrow(decideJevEntry(evidenceObj))
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, decidedAt, target.selectedSymbols),
    )
    const pricing = streamingFixtureFromRaw(snapshot, pricingQuery).snapshot
    const committed = await Effect.runPromise(
      matchedCommittedDecisionFixture(
        { observation: obs, snapshot, portfolio, protocol, draft },
        evidenceObj,
        '100000000000',
        pricing,
        6,
        1,
      ),
    )
    return { account, target, committed }
  }

  const first = await buildDecision(45, 'a'.repeat(64))
  expect(first.target.selectedSymbols).toHaveLength(1)
  const leg1 = first.target.selectedSymbols[0]!
  const leg1IntentId = first.committed.orderedIntentIds[0]!
  const leg1Qty = first.committed.targetPlan.intentTargets[0]!.quantityAtoms
  const leg1Side = first.committed.targetPlan.intentTargets[0]!.side

  const second = await buildDecision(46, 'c'.repeat(64), leg1)
  expect(second.target.selectedSymbols).toHaveLength(1)
  const leg2 = second.target.selectedSymbols[0]!
  expect(leg2).not.toBe(leg1)
  const leg2IntentId = second.committed.orderedIntentIds[0]!
  const leg2Qty = second.committed.targetPlan.intentTargets[0]!.quantityAtoms
  const leg2Side = second.committed.targetPlan.intentTargets[0]!.side

  const refs = [first.committed, second.committed].map((doc) => ({
    source: 'entry' as const,
    key: doc.bindings.cycleId,
    cycle_id: doc.bindings.cycleId,
    decision_hash: doc.contentHash,
    created_at: new Date(doc.createdAt),
  }))
  const docs = [first.committed, second.committed].map((doc, idx) => ({
    ...refs[idx]!,
    document_json: JSON.stringify(doc),
  }))

  const t1In = new Date(openMs + 46 * 60_000 + 5_000).toISOString()
  const t1Out = new Date(openMs + 90 * 60_000).toISOString()
  const t2In = new Date(openMs + 47 * 60_000 + 5_000).toISOString()
  const t2Out = new Date(openMs + 95 * 60_000).toISOString()
  const oppositeSide = (side: OrderSide) => (side === OrderSide.Buy ? OrderSide.Sell : OrderSide.Buy)
  const orders = [
    {
      id: 'ord-leg1-in',
      parentId: null,
      symbol: leg1,
      side: leg1Side,
      type: OrderType.Limit,
      status: OrderStatus.Filled,
      quantityAtoms: leg1Qty,
      limitMicros: '100250000',
      stopMicros: null,
      exitReferenceMicros: null,
      entryId: null,
      submitStartedAt: t1In,
      openedAt: t1In,
      terminalAt: t1In,
      protective: false,
      intentId: leg1IntentId,
      strategyDecisionHash: first.committed.bindings.strategyDecisionHash,
      protectionEntryHash: null,
      intentCreatedAt: null,
      canceledObservedAt: null,
    },
    {
      id: 'ord-leg1-out',
      parentId: null,
      symbol: leg1,
      side: oppositeSide(leg1Side),
      type: OrderType.Limit,
      status: OrderStatus.Filled,
      quantityAtoms: leg1Qty,
      limitMicros: '102000000',
      stopMicros: null,
      exitReferenceMicros: null,
      entryId: null,
      openedAt: t1Out,
      terminalAt: t1Out,
      protective: false,
      intentId: null,
      strategyDecisionHash: null,
      protectionEntryHash: null,
      intentCreatedAt: null,
      canceledObservedAt: null,
    },
    {
      id: 'ord-leg2-in',
      parentId: null,
      symbol: leg2,
      side: leg2Side,
      type: OrderType.Limit,
      status: OrderStatus.Filled,
      quantityAtoms: leg2Qty,
      limitMicros: '100250000',
      stopMicros: null,
      exitReferenceMicros: null,
      entryId: null,
      openedAt: t2In,
      terminalAt: t2In,
      protective: false,
      intentId: leg2IntentId,
      strategyDecisionHash: second.committed.bindings.strategyDecisionHash,
      protectionEntryHash: null,
      intentCreatedAt: null,
      canceledObservedAt: null,
    },
    {
      id: 'ord-leg2-out',
      parentId: null,
      symbol: leg2,
      side: oppositeSide(leg2Side),
      type: OrderType.Limit,
      status: OrderStatus.Filled,
      quantityAtoms: leg2Qty,
      limitMicros: '98000000',
      stopMicros: null,
      exitReferenceMicros: null,
      entryId: null,
      openedAt: t2Out,
      terminalAt: t2Out,
      protective: false,
      intentId: null,
      strategyDecisionHash: null,
      protectionEntryHash: null,
      intentCreatedAt: null,
      canceledObservedAt: null,
    },
  ]
  const fills = [
    {
      id: 'fill-leg1-in',
      orderId: 'ord-leg1-in',
      symbol: leg1,
      side: leg1Side,
      at: t1In,
      observedAt: t1In,
      availableAt: t1In,
      quantityAtoms: leg1Qty,
      priceAtoms: '100000000000',
      feeMicros: '100000',
      realizedMicros: '0',
    },
    {
      id: 'fill-leg1-out',
      orderId: 'ord-leg1-out',
      symbol: leg1,
      side: oppositeSide(leg1Side),
      at: t1Out,
      observedAt: t1Out,
      availableAt: t1Out,
      quantityAtoms: leg1Qty,
      priceAtoms: '102000000000',
      feeMicros: '150000',
      realizedMicros: '200000000',
    },
    {
      id: 'fill-leg2-in',
      orderId: 'ord-leg2-in',
      symbol: leg2,
      side: leg2Side,
      at: t2In,
      observedAt: t2In,
      availableAt: t2In,
      quantityAtoms: leg2Qty,
      priceAtoms: '100000000000',
      feeMicros: '200000',
      realizedMicros: '0',
    },
    {
      id: 'fill-leg2-out',
      orderId: 'ord-leg2-out',
      symbol: leg2,
      side: oppositeSide(leg2Side),
      at: t2Out,
      observedAt: t2Out,
      availableAt: t2Out,
      quantityAtoms: leg2Qty,
      priceAtoms: '98000000000',
      feeMicros: '300000',
      realizedMicros: '-120000000',
    },
  ]

  const sql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray) => {
        const q = parts.join('?').trimStart()
        if (q.includes('FROM authority_generations')) return Effect.succeed([{ key: 'paper-fixture' }])
        if (q.startsWith('WITH bounds'))
          return Effect.succeed([
            { startAt: new Date(`${date}T04:00:00.000Z`), endAt: new Date(`${date}T23:00:00.000Z`) },
          ])
        if (q.startsWith('WITH cycles')) return Effect.succeed(refs)
        if (q.includes('AS document_json')) return Effect.succeed(docs)
        if (q.includes('count(*)::integer AS count FROM broker_events')) return Effect.succeed([{ count: 0 }])
        if (q.includes('FROM fills f JOIN broker_events e')) return Effect.succeed(fills)
        if (q.includes('WITH history AS MATERIALIZED')) return Effect.succeed(orders)
        return Effect.succeed([])
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )

  const { input } = await Effect.runPromise(
    readTimedProfitability(sql, first.account, [date], BrokerEnvironment.Sandbox),
  )
  const decoded = Result.getOrThrow(decodeAuditInput(input))
  const s = decoded.sessions[0]!
  expect(s.entries).toHaveLength(2)
  const entry1 = s.entries.find((e) => e.id === leg1IntentId)!
  const entry2 = s.entries.find((e) => e.id === leg2IntentId)!
  expect(entry1).toMatchObject({ symbol: leg1 })
  expect(entry2).toMatchObject({ symbol: leg2 })

  const report = analyzeProfitability(decoded)
  const decodedReceipt = Result.getOrThrow(Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)(report))
  const entries = decodedReceipt.sessions[0]!.entries
  expect(entries.find((entry) => entry.id === leg1IntentId)?.riskRemainingAtSubmitStartMs).toBe(
    Date.parse(first.committed.deltaRisk[0]!.evaluation.decision.expiresAt) - Date.parse(t1In),
  )
  // The second order opened and filled, but has no submit-start evidence.
  const decodedSecond = entries.find((entry) => entry.id === leg2IntentId)
  expect(decodedSecond).toBeDefined()
  expect(decodedSecond).not.toHaveProperty('riskRemainingAtSubmitStartMs')
})

test('attaches intents.terminal_outcome onto unsubmitted entries bounded by session endAt', async () => {
  const account = 'paper-fixture'
  const document = await Effect.runPromise(
    makePersistenceDocumentFixture(account, 1, false, candidateJevProtocolV58Document),
  )
  const target = document.strategyDecision
  if (target?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Expected a native Jev entry fixture')
  const date = target.sessionDate
  const endAt = new Date(`${date}T23:00:00.000Z`)
  const intentId = document.orderedIntentIds[0]!
  const ref = {
    source: 'entry',
    key: document.bindings.cycleId,
    cycle_id: document.bindings.cycleId,
    decision_hash: document.contentHash,
    created_at: new Date(document.createdAt),
  }
  const seenIntentQuery: Array<{
    readonly hasEndAtBound: boolean
    readonly accountId: unknown
    readonly ids: unknown
    readonly endAt: unknown
  }> = []
  const sql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray, ...values: readonly unknown[]) => {
        const query = parts.join('?').trimStart()
        if (query.includes('FROM authority_generations')) return Effect.succeed([{ key: 'paper-fixture' }])
        if (query.startsWith('WITH bounds'))
          return Effect.succeed([{ startAt: new Date(`${date}T04:00:00.000Z`), endAt }])
        if (query.startsWith('WITH cycles')) return Effect.succeed([ref])
        if (query.includes('AS document_json'))
          return Effect.succeed([{ ...ref, document_json: JSON.stringify(document) }])
        if (query.includes('count(*)::integer AS count FROM broker_events')) return Effect.succeed([{ count: 0 }])
        if (query.includes('FROM intents')) {
          seenIntentQuery.push({
            hasEndAtBound: query.includes('updated_at<'),
            accountId: values[0],
            ids: values[1],
            endAt: values[2],
          })
          return Effect.succeed([{ id: intentId, terminalOutcome: TerminalOutcome.Expired }])
        }
        return Effect.succeed([])
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )
  const { input } = await Effect.runPromise(readTimedProfitability(sql, account, [date], BrokerEnvironment.Sandbox))
  const evidence = Result.getOrThrow(decodeAuditInput(input))
  expect(seenIntentQuery).toEqual([{ hasEndAtBound: true, accountId: account, ids: [intentId], endAt }])
  expect(evidence.sessions[0]?.orders).toEqual([])
  expect(evidence.sessions[0]?.entries[0]).toMatchObject({
    id: intentId,
    intentTerminalOutcome: TerminalOutcome.Expired,
  })
})

test('audit parallelism respects available memory as well as cores and retained rows', () => {
  const MiB = 1024 ** 2
  expect(auditDecisionWorkerCount(24, 4, 512 * MiB)).toBe(0)
  expect(auditDecisionWorkerCount(24, 4, 2048 * MiB)).toBe(2)
  expect(auditDecisionWorkerCount(24, 1, 8192 * MiB)).toBe(0)
  expect(auditDecisionWorkerCount(3, 4, 8192 * MiB)).toBe(0)
  expect(auditDecisionWorkerCount(4, 16, 8192 * MiB)).toBe(4)
  expect(auditDecisionWorkerCount(24, 16, 8192 * MiB)).toBe(8)
})

test('worker-pool readDecisions matches inline projectAuditDecisionRow across mixed JEV_V59 rows and rejects tampered payloads', async () => {
  const { makeV59Response, v59SessionFixture } = await import('@/src/jev/v59-xenon-cutover.test-support')
  const { buildV59XenonJevRequestFromEntryInput } = await import('@/src/jev/v59-xenon-candidate-request')
  const { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } =
    await import('@/src/jev/batch')
  const { prepareJevTradingSignalBatch } = await import('@/src/jev/trading-signals')
  const { makeJevEvaluationReceipt, JevOutcome } = await import('@/src/jev/evidence')
  const { makeJevResolution, JevResolutionStatus } = await import('@/src/jev/resolution')
  const { flatJevPortfolioAt, nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } =
    await import('@/src/jev/native.test-support')
  const { makeJevObservation, ownJevObservation } = await import('@/src/jev/observation')
  const { JevPurpose } = await import('@/src/jev/portfolio')
  const { candidateJevProtocolV59Document } = await import('@/src/jev/protocol')
  const { makeIntradayMomentumTestSnapshot } = await import('@/src/strategy/intraday-momentum/test-support')
  const { streamingFixtureFromRaw, streamingFixtureRequest } = await import('@/src/testing/streaming-market-fixture')
  const { canonicalHashV1Result } = await import('@/src/hash')
  const { decideJevEntry } = await import('@/src/jev/decision')
  const { matchedCommittedDecisionFixture } = await import('@/src/intraday-replay/matched-entry.test-support')
  const { regularEquitySessions } = await import('@/src/market-hours')
  const { jevPricingQuery } = await import('@/src/jev/runtime')
  const { originatingXenonDecisionMinute } = await import('@/src/jev/xenon-signals')

  const { calendar, sessionDate: date } = streamingFixtureRequest()
  const openMs = Date.parse(regularEquitySessions(calendar).find((entry) => entry.date === date)!.openAt)

  const makeDoc = async (
    kind: 'planned' | 'veto' | 'pure-no-trade' | 'corrupt' | 'source-gap',
    minute: number,
    seedHex: string,
  ) => {
    const proto = candidateJevProtocolV59Document
    const origin = originatingXenonDecisionMinute(minute, 2, proto) ?? minute
    const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
    const portfolio =
      kind === 'planned' ? xenonOpeningPortfolioAt(observedAt) : Result.getOrThrow(flatJevPortfolioAt(observedAt))
    const account = portfolio.brokerState.account.accountId
    const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, proto)
    const values = (n: number) => Object.fromEntries(query.candidateSymbols.map((s) => [s, n]))
    const raw = makeIntradayMomentumTestSnapshot(protocol, query, values(0.002), 100, values(1_000))
    const { snapshot } = streamingFixtureFromRaw(
      kind === 'planned'
        ? {
            ...raw,
            trades: [
              ...raw.trades.map((trade) => ({
                ...trade,
                eventAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
                ingestedAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
              })),
              ...raw.trades.map((trade) => ({
                ...trade,
                sourceOffset: String(Number(trade.sourceOffset) + raw.trades.length),
              })),
            ],
            bars: raw.bars.map((bar) => ({
              ...bar,
              close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : 100.2,
            })),
          }
        : {
            ...raw,
            bars: raw.bars.map((bar) => ({ ...bar, close: 100.2, volume: 5000 })),
            quotes:
              kind === 'source-gap'
                ? raw.quotes
                    .filter(({ symbol }) => !['AAPL', 'INTC', 'QQQ', 'AMD'].includes(symbol))
                    .map((quote) =>
                      quote.symbol === 'NVDA'
                        ? { ...quote, eventAt: new Date(Date.parse(observedAt) - 60_000).toISOString() }
                        : quote,
                    )
                : raw.quotes,
          },
      query,
    )
    const { xenonHistory, equityShortEligibility } = v59SessionFixture(
      query.candidateSymbols,
      account,
      observedAt,
      openMs,
      true,
      kind !== 'pure-no-trade',
    )
    const draft = nativeJevCycleDraft(protocol, calendar, account, seedHex.repeat(64))
    const obs = Result.getOrThrow(
      makeJevObservation({
        cycleId: draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        xenonHistory,
        ...(kind === 'planned' ? { equityShortEligibility } : {}),
      }),
    )
    const owned = Result.getOrThrow(ownJevObservation(obs.payload))
    const expiresAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString()
    const prepared = Result.getOrThrow(prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8))
    const requestedIndices = prepared.plan.candidates
      .map((c, idx) => (c.status === JevCandidatePlanStatus.Requested ? idx : -1))
      .filter((idx) => idx >= 0)
    const candidates = prepared.plan.candidates.map((candidate, idx) => {
      if (candidate.status === JevCandidatePlanStatus.Excluded) {
        return { status: JevCandidateResultStatus.Excluded, symbol: candidate.symbol }
      }
      const req = candidate.request
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
      const v59Req = built.jevRequest as Parameters<typeof makeV59Response>[0]
      const startedAt = new Date(Date.parse(observedAt) + 10).toISOString()
      const completedAt = new Date(Date.parse(observedAt) + 100).toISOString()
      const handoffMaterial = {
        schemaVersion: 'bayn.entry-handoff.v6' as const,
        requestId: req.requestId,
        inputHash: req.requestHash,
        visualRequestHash: built.chartHash,
        recordedAt: startedAt,
        disposition: { status: 'READY' as const, jevRequest: v59Req, jevRequestHash: built.jevRequestHash },
      }
      const handoff = { ...handoffMaterial, handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)) }
      const v59Resp =
        kind === 'veto' && idx === requestedIndices[0]
          ? makeV59Response(v59Req, { exhaustionChase: 0.9 })
          : makeV59Response(v59Req)
      const jev = {
        status: 'RECEIVED' as const,
        inference: {
          requestHash: built.jevRequestHash,
          responseHash: Result.getOrThrow(canonicalHashV1Result(v59Resp)),
          startedAt,
          completedAt,
          response: v59Resp,
        },
      }
      const receipt = Result.getOrThrow(
        makeJevEvaluationReceipt(req, {
          schemaVersion: 'bayn.jev-evaluation-receipt.v3',
          requestId: req.requestId,
          startedAt,
          completedAt,
          outcome: { status: JevOutcome.Completed, completion: { handoff, completedAt, jev } },
        }),
      )
      const resolution = Result.getOrThrow(
        makeJevResolution(req, receipt, {
          schemaVersion: 'bayn.jev-evaluation-resolution.v1',
          requestId: req.requestId,
          status: JevResolutionStatus.Recorded,
          receiptHash: receipt.receiptHash,
        }),
      )
      return {
        status: JevCandidateResultStatus.Resolved,
        symbol: candidate.symbol,
        requestId: req.requestId,
        receipt,
        resolution,
      }
    })
    const decidedAt = new Date(Date.parse(observedAt) + 200).toISOString()
    const batchResult = Result.getOrThrow(
      makeJevBatchResult(prepared.plan, {
        schemaVersion: 'bayn.jev-batch-result.v1',
        batchId: prepared.plan.batchId,
        completedAt: decidedAt,
        candidates,
      }),
    )
    const evidenceObj = { observation: obs.payload, batchPlan: prepared.plan, batchResult, decidedAt }
    const target = Result.getOrThrow(decideJevEntry(evidenceObj))
    const pricing =
      kind === 'planned' && target.selectedSymbols.length > 0
        ? streamingFixtureFromRaw(
            snapshot,
            Result.getOrThrow(jevPricingQuery(draft, protocol, calendar, decidedAt, target.selectedSymbols)),
          ).snapshot
        : snapshot
    const committed = await Effect.runPromise(
      matchedCommittedDecisionFixture(
        { observation: obs, snapshot, portfolio, protocol, draft },
        evidenceObj,
        '100000000000',
        pricing,
        kind === 'planned' ? 6 : 3,
        1,
      ),
    )
    const doc = (() => {
      if (kind !== 'corrupt') return committed
      if (committed.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7') {
        throw new Error('Expected native Jev entry target for corrupt test row')
      }
      return {
        ...committed,
        strategyDecision: {
          ...committed.strategyDecision,
          evidence: {
            ...committed.strategyDecision.evidence,
            observation: {
              ...committed.strategyDecision.evidence.observation,
              cycleId: 'f'.repeat(64),
            },
          },
        },
      }
    })()
    return {
      account,
      row: {
        source: 'entry' as const,
        key: committed.bindings.cycleId,
        cycle_id: committed.bindings.cycleId,
        decision_hash: committed.contentHash,
        created_at: new Date(committed.createdAt),
        document_json: JSON.stringify(doc),
      },
    }
  }

  const built = [
    await makeDoc('planned', 45, '1'),
    await makeDoc('veto', 2, '2'),
    await makeDoc('pure-no-trade', 5, '3'),
    await makeDoc('corrupt', 6, '4'),
    await makeDoc('source-gap', 1, '5'),
    await makeDoc('source-gap', 3, '6'),
  ]
  const account = built[0]!.account
  const rows = built.map((item) => item.row)
  const refs = rows.map(({ document_json: _json, ...ref }) => ref)
  const inline = rows.map((row) => projectAuditDecisionRow(row, account, date))
  const [sourceGap, lastTick] = inline.slice(-2)
  expect(sourceGap).toMatchObject({ verified: true, entries: [], jevEvaluations: [] })
  expect(sourceGap!.skippedEntries).toHaveLength(4)
  expect(Object.fromEntries(sourceGap!.skippedEntries.map(({ symbol, reason }) => [symbol, reason]))).toEqual({
    AAPL: EntrySkipReason.SourceNotReady,
    NVDA: EntrySkipReason.SourceStale,
    INTC: EntrySkipReason.SourceNotReady,
    QQQ: EntrySkipReason.SourceNotReady,
  })
  // The final grace tick cannot start a new pair, even with a complete quote feed.
  expect(lastTick).toMatchObject({ verified: true, entries: [], jevEvaluations: [], skippedEntries: [] })

  const sql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray, entryKeys?: unknown) => {
        const q = parts.join('?').trimStart()
        if (q.includes('FROM authority_generations')) return Effect.succeed([{ key: 'paper-fixture' }])
        if (q.startsWith('WITH bounds'))
          return Effect.succeed([
            { startAt: new Date(`${date}T04:00:00.000Z`), endAt: new Date(`${date}T23:00:00.000Z`) },
          ])
        if (q.startsWith('WITH cycles')) return Effect.succeed(refs)
        if (q.includes('AS document_json') && Array.isArray(entryKeys))
          return Effect.succeed(rows.filter(({ key }) => entryKeys.includes(key)))
        if (q.includes('count(*)::integer AS count FROM broker_events')) return Effect.succeed([{ count: 0 }])
        return Effect.succeed([])
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )

  const { input } = await Effect.runPromise(readTimedProfitability(sql, account, [date], BrokerEnvironment.Sandbox))
  const session = Result.getOrThrow(decodeAuditInput(input)).sessions[0]!
  expect(session.entries).toEqual(inline.flatMap((p) => p.entries))
  expect(session.skippedEntries ?? []).toEqual(inline.flatMap((p) => p.skippedEntries))
  expect(session.jevEvaluations ?? []).toEqual(inline.flatMap((p) => p.jevEvaluations))
  expect(session.unverifiedDecisions).toBe(1)
  expect(session.entries.length).toBe(1)
  expect((session.skippedEntries ?? []).length).toBeGreaterThanOrEqual(2)
  expect((session.jevEvaluations ?? []).length).toBeGreaterThanOrEqual(2)

  // Ensure worker-pool path also rejects a disappeared row with AuditScopeError.
  const missingSql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray) => {
        const q = parts.join('?').trimStart()
        if (q.includes('FROM authority_generations')) return Effect.succeed([{ key: 'paper-fixture' }])
        if (q.startsWith('WITH bounds'))
          return Effect.succeed([
            { startAt: new Date(`${date}T04:00:00.000Z`), endAt: new Date(`${date}T23:00:00.000Z`) },
          ])
        if (q.startsWith('WITH cycles')) return Effect.succeed(refs)
        if (q.includes('AS document_json')) return Effect.succeed(rows.slice(0, 3))
        return Effect.succeed([])
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )
  const missingErr = await Effect.runPromise(
    Effect.flip(readTimedProfitability(missingSql, account, [date], BrokerEnvironment.Sandbox)),
  )
  expect(missingErr).toMatchObject({
    _tag: 'AuditScopeError',
    message: `Retained decisions disappeared during audit for ${date}`,
  })
})

test('binds JEV_V59 audit admissionMode, rejections, activePolicy, and counts to persisted featureFlags', async () => {
  const { makeV59Response, v59SessionFixture } = await import('@/src/jev/v59-xenon-cutover.test-support')
  const { buildV59XenonJevRequestFromEntryInput } = await import('@/src/jev/v59-xenon-candidate-request')
  const { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } =
    await import('@/src/jev/batch')
  const { prepareJevTradingSignalBatch } = await import('@/src/jev/trading-signals')
  const { makeJevEvaluationReceipt, JevOutcome } = await import('@/src/jev/evidence')
  const { makeJevResolution, JevResolutionStatus } = await import('@/src/jev/resolution')
  const { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } =
    await import('@/src/jev/native.test-support')
  const { makeJevObservation, ownJevObservation } = await import('@/src/jev/observation')
  const { JevPurpose } = await import('@/src/jev/portfolio')
  const { candidateJevProtocolV59Document } = await import('@/src/jev/protocol')
  const { entryFeatureFlagsVersion, resolveBaynFeatureFlagsOverride } = await import('@/src/feature-flags/catalog')
  const { makeIntradayMomentumTestSnapshot } = await import('@/src/strategy/intraday-momentum/test-support')
  const { streamingFixtureFromRaw, streamingFixtureRequest } = await import('@/src/testing/streaming-market-fixture')
  const { canonicalHashV1Result } = await import('@/src/hash')
  const { decideJevEntry } = await import('@/src/jev/decision')
  const { matchedCommittedTargetFixture } = await import('@/src/intraday-replay/matched-entry.test-support')
  const { regularEquitySessions } = await import('@/src/market-hours')
  const { jevPricingQuery } = await import('@/src/jev/runtime')
  const { originatingXenonDecisionMinute, xenonEntryOrdersWithFeatures } = await import('@/src/jev/xenon-signals')

  const { calendar, sessionDate: date } = streamingFixtureRequest()
  const openMs = Date.parse(regularEquitySessions(calendar).find((entry) => entry.date === date)!.openAt)
  // Accepted by VETO_ONLY (unimodal middle score peak, no red flags), rejected by CONVICTION (BOTH_CORE_UNCERTAIN).
  const weakOverrides = {
    catalyst: 0.4,
    excursion: 0.45,
    scoreProbs: { '0': 0.05, '1': 0.1, '2': 0.45, '3': 0.25, '4': 0.15 },
  }
  const convFlags = resolveBaynFeatureFlagsOverride({ xenonRollingConvictionMode: true })
  const unrelatedFlags = resolveBaynFeatureFlagsOverride({ xenonP2SingleLegPerWindow: true })

  const makeRow = async (options: {
    readonly minute: number
    readonly seedHex: string
    readonly featureFlags?: typeof convFlags
    readonly sparseFirst?: boolean
  }) => {
    const proto = candidateJevProtocolV59Document
    const origin = originatingXenonDecisionMinute(options.minute, 2, proto) ?? options.minute
    const observedAt = new Date(openMs + (options.minute + 1) * 60_000 + 1_000).toISOString()
    const portfolio = xenonOpeningPortfolioAt(observedAt)
    const account = portfolio.brokerState.account.accountId
    const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, proto)
    const values = (n: number) => Object.fromEntries(query.candidateSymbols.map((s) => [s, n]))
    const raw = makeIntradayMomentumTestSnapshot(protocol, query, values(0.002), 100, values(1_000))
    const endClose = 100.5
    const { snapshot } = streamingFixtureFromRaw(
      {
        ...raw,
        trades: [
          ...raw.trades.map((trade) => ({
            ...trade,
            price: endClose,
            eventAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
            ingestedAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
          })),
          ...raw.trades.map((trade) => ({
            ...trade,
            price: endClose,
            sourceOffset: String(Number(trade.sourceOffset) + raw.trades.length),
          })),
        ],
        quotes: raw.quotes.map((quote) => ({
          ...quote,
          bidPrice: 100.49,
          askPrice: 100.51,
        })),
        bars: raw.bars.map((bar) => ({
          ...bar,
          close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : endClose,
        })),
      },
      query,
    )
    const { xenonHistory, equityShortEligibility } = v59SessionFixture(
      query.candidateSymbols,
      account,
      observedAt,
      openMs,
      true,
      true,
    )
    const draft = nativeJevCycleDraft(protocol, calendar, account, options.seedHex.repeat(64))
    const obs = Result.getOrThrow(
      makeJevObservation({
        cycleId: draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        xenonHistory,
        equityShortEligibility,
      }),
    )
    const owned = Result.getOrThrow(ownJevObservation(obs.payload))
    const orderContexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(owned.verified, { graceMinutes: 2 }))
    const weakSymbol = orderContexts[0]!.order.symbol
    const sparseSymbol = options.sparseFirst === true ? orderContexts[1]?.order.symbol : undefined
    const expiresAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString()
    const prepared = Result.getOrThrow(prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8))
    const candidates = prepared.plan.candidates.map((candidate) => {
      if (candidate.status === JevCandidatePlanStatus.Excluded) {
        return { status: JevCandidateResultStatus.Excluded, symbol: candidate.symbol }
      }
      const req = candidate.request
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
      const v59Req = built.jevRequest as Parameters<typeof makeV59Response>[0]
      const startedAt = new Date(Date.parse(observedAt) + 10).toISOString()
      const completedAt = new Date(Date.parse(observedAt) + 100).toISOString()
      const handoffMaterial = {
        schemaVersion: 'bayn.entry-handoff.v6' as const,
        requestId: req.requestId,
        inputHash: req.requestHash,
        visualRequestHash: built.chartHash,
        recordedAt: startedAt,
        disposition: { status: 'READY' as const, jevRequest: v59Req, jevRequestHash: built.jevRequestHash },
      }
      const handoff = { ...handoffMaterial, handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)) }
      const v59Resp =
        candidate.symbol === sparseSymbol
          ? makeV59Response(v59Req, { chartIdentifiable: 0.2 })
          : candidate.symbol === weakSymbol
            ? makeV59Response(v59Req, weakOverrides)
            : makeV59Response(v59Req)
      const jev = {
        status: 'RECEIVED' as const,
        inference: {
          requestHash: built.jevRequestHash,
          responseHash: Result.getOrThrow(canonicalHashV1Result(v59Resp)),
          startedAt,
          completedAt,
          response: v59Resp,
        },
      }
      const receipt = Result.getOrThrow(
        makeJevEvaluationReceipt(req, {
          schemaVersion: 'bayn.jev-evaluation-receipt.v3',
          requestId: req.requestId,
          startedAt,
          completedAt,
          outcome: { status: JevOutcome.Completed, completion: { handoff, completedAt, jev } },
        }),
      )
      const resolution = Result.getOrThrow(
        makeJevResolution(req, receipt, {
          schemaVersion: 'bayn.jev-evaluation-resolution.v1',
          requestId: req.requestId,
          status: JevResolutionStatus.Recorded,
          receiptHash: receipt.receiptHash,
        }),
      )
      return {
        status: JevCandidateResultStatus.Resolved,
        symbol: candidate.symbol,
        requestId: req.requestId,
        receipt,
        resolution,
      }
    })
    const decidedAt = new Date(Date.parse(observedAt) + 200).toISOString()
    const batchResult = Result.getOrThrow(
      makeJevBatchResult(prepared.plan, {
        schemaVersion: 'bayn.jev-batch-result.v1',
        batchId: prepared.plan.batchId,
        completedAt: decidedAt,
        candidates,
      }),
    )
    const evidenceObj = { observation: obs.payload, batchPlan: prepared.plan, batchResult, decidedAt }
    const target = Result.getOrThrow(
      decideJevEntry(
        evidenceObj,
        options.featureFlags === undefined ? undefined : { featureFlags: options.featureFlags },
      ),
    )
    const pricing =
      target.selectedSymbols.length > 0
        ? streamingFixtureFromRaw(
            snapshot,
            Result.getOrThrow(jevPricingQuery(draft, protocol, calendar, decidedAt, target.selectedSymbols)),
          ).snapshot
        : snapshot
    const committed = await Effect.runPromise(
      matchedCommittedTargetFixture(
        { observation: obs, snapshot, portfolio, protocol, draft },
        target,
        '100000000000',
        pricing,
        6,
        1,
      ),
    )
    return {
      account,
      weakSymbol,
      sparseSymbol,
      doc: committed,
      row: {
        source: 'entry' as const,
        key: committed.bindings.cycleId,
        cycle_id: committed.bindings.cycleId,
        decision_hash: committed.contentHash,
        created_at: new Date(committed.createdAt),
        document_json: JSON.stringify(committed),
      },
    }
  }

  const runReport = async (account: string, rows: readonly Awaited<ReturnType<typeof makeRow>>['row'][]) => {
    const refs = rows.map(({ document_json: _json, ...ref }) => ref)
    const sql = postgresQueryFixture(
      Object.assign(
        (parts: TemplateStringsArray, entryKeys?: unknown) => {
          const q = parts.join('?').trimStart()
          if (q.includes('FROM authority_generations')) return Effect.succeed([{ key: 'paper-fixture' }])
          if (q.startsWith('WITH bounds'))
            return Effect.succeed([
              { startAt: new Date(`${date}T04:00:00.000Z`), endAt: new Date(`${date}T23:00:00.000Z`) },
            ])
          if (q.startsWith('WITH cycles')) return Effect.succeed(refs)
          if (q.includes('AS document_json') && Array.isArray(entryKeys))
            return Effect.succeed(rows.filter(({ key }) => entryKeys.includes(key)))
          if (q.includes('count(*)::integer AS count FROM broker_events')) return Effect.succeed([{ count: 0 }])
          return Effect.succeed([])
        },
        { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
      ),
    )
    const { input } = await Effect.runPromise(readTimedProfitability(sql, account, [date], BrokerEnvironment.Sandbox))
    const decoded = Result.getOrThrow(decodeAuditInput(input))
    return { session: decoded.sessions[0]!, report: analyzeProfitability(decoded).sessions[0]! }
  }

  const p2On = await makeRow({ minute: 90, seedHex: '1', featureFlags: convFlags })
  const p2Sparse = await makeRow({ minute: 105, seedHex: '2', featureFlags: convFlags, sparseFirst: true })
  const p2Off = await makeRow({ minute: 90, seedHex: '3' })
  const p2UnrelatedFlag = await makeRow({ minute: 90, seedHex: '4', featureFlags: unrelatedFlags })
  const f1On = await makeRow({ minute: 1, seedHex: '5', featureFlags: convFlags })
  const account = p2On.account

  // 1) P2_MID ON: weak response rejected under CONVICTION, strong leg admitted.
  const p2OnProj = projectAuditDecisionRow(p2On.row, account, date)
  expect(p2OnProj.verified).toBe(true)
  expect(p2OnProj.jevEvaluations.length).toBeGreaterThanOrEqual(2)
  expect(
    p2OnProj.jevEvaluations.every((e) => e.xenonTag.startsWith('P2_MID') && e.admissionMode === 'CONVICTION'),
  ).toBe(true)
  const weakOnEval = p2OnProj.jevEvaluations.find((e) => e.symbol === p2On.weakSymbol)!
  expect(weakOnEval).toMatchObject({
    admissionMode: 'CONVICTION',
    usable: true,
    activeAdmitted: false,
    activeReason: 'BOTH_CORE_UNCERTAIN',
    convictionAdmitted: false,
    convictionReason: 'BOTH_CORE_UNCERTAIN',
  })
  const strongOnEval = p2OnProj.jevEvaluations.find((e) => e.symbol !== p2On.weakSymbol)!
  expect(strongOnEval).toMatchObject({
    admissionMode: 'CONVICTION',
    usable: true,
    activeAdmitted: true,
    activeReason: null,
    convictionAdmitted: true,
    convictionReason: null,
  })
  expect(p2OnProj.skippedEntries.find((s) => s.symbol === p2On.weakSymbol)).toMatchObject({
    reason: EntrySkipReason.JevVeto,
    detail: 'BOTH_CORE_UNCERTAIN',
  })
  const p2OnReport = await runReport(account, [p2On.row])
  expect(p2OnReport.report.xenonAttribution?.jevFilter).toMatchObject({
    activePolicy: 'CONVICTION',
    activeAdmitted: p2OnProj.jevEvaluations.filter((e) => e.activeAdmitted).length,
    activeRejected: 1,
    activeRejectionsByReason: { BOTH_CORE_UNCERTAIN: 1 },
    counterfactualConvictionAdmitted: p2OnProj.jevEvaluations.filter((e) => e.convictionAdmitted).length,
    counterfactualConvictionRejected: 1,
  })

  // 2) Sparse evidence on P2_MID ON: unreadable chart rejects and keeps CONVICTION admissionMode.
  expect(p2Sparse.sparseSymbol).toBeDefined()
  const p2SparseProj = projectAuditDecisionRow(p2Sparse.row, account, date)
  expect(p2SparseProj.verified).toBe(true)
  expect(p2SparseProj.jevEvaluations.find((e) => e.symbol === p2Sparse.sparseSymbol)).toMatchObject({
    admissionMode: 'CONVICTION',
    usable: true,
    activeAdmitted: false,
    activeReason: 'UNREADABLE_CHART',
    convictionReason: 'UNREADABLE_CHART',
  })
  const p2SparseReport = await runReport(account, [p2Sparse.row])
  expect(p2SparseReport.report.xenonAttribution?.jevFilter).toMatchObject({
    activePolicy: 'CONVICTION',
    activeRejected: 2,
  })
  expect(p2SparseReport.report.xenonAttribution?.jevFilter?.activeRejectionsByReason).toMatchObject({
    BOTH_CORE_UNCERTAIN: 1,
    UNREADABLE_CHART: 1,
  })

  // 3) P2_MID OFF (omitted or unrelated flag ON with conviction OFF): weak response admitted under VETO_ONLY.
  for (const offRow of [p2Off, p2UnrelatedFlag]) {
    const offProj = projectAuditDecisionRow(offRow.row, account, date)
    expect(offProj.verified).toBe(true)
    expect(offProj.jevEvaluations.every((e) => e.admissionMode === 'VETO_ONLY')).toBe(true)
    expect(offProj.jevEvaluations.find((e) => e.symbol === offRow.weakSymbol)).toMatchObject({
      admissionMode: 'VETO_ONLY',
      usable: true,
      activeAdmitted: true,
      activeReason: null,
      convictionAdmitted: false,
      convictionReason: 'BOTH_CORE_UNCERTAIN',
    })
    const offReport = await runReport(account, [offRow.row])
    expect(offReport.report.xenonAttribution?.jevFilter).toMatchObject({
      activePolicy: 'VETO_ONLY',
      activeAdmitted: offProj.jevEvaluations.length,
      activeRejected: 0,
      counterfactualConvictionRejected: 1,
    })
  }

  // 4) Unrelated F1 opening decision with conviction flag ON stays VETO_ONLY; mixed session reports MIXED.
  const f1OnProj = projectAuditDecisionRow(f1On.row, account, date)
  expect(f1OnProj.verified).toBe(true)
  expect(f1OnProj.jevEvaluations.length).toBeGreaterThanOrEqual(2)
  expect(f1OnProj.jevEvaluations.every((e) => e.xenonTag.startsWith('F1_') && e.admissionMode === 'VETO_ONLY')).toBe(
    true,
  )
  expect(f1OnProj.jevEvaluations.find((e) => e.symbol === f1On.weakSymbol)).toMatchObject({
    admissionMode: 'VETO_ONLY',
    usable: true,
    activeAdmitted: true,
    activeReason: null,
    convictionAdmitted: false,
  })
  const f1OnlyReport = await runReport(account, [f1On.row])
  expect(f1OnlyReport.report.xenonAttribution?.jevFilter?.activePolicy).toBe('VETO_ONLY')

  const mixedReport = await runReport(account, [f1On.row, p2On.row])
  const allMixedEvals = [...f1OnProj.jevEvaluations, ...p2OnProj.jevEvaluations]
  expect(mixedReport.report.xenonAttribution?.jevFilter).toMatchObject({
    activePolicy: 'MIXED',
    activeAdmitted: allMixedEvals.filter((e) => e.activeAdmitted).length,
    activeRejected: allMixedEvals.filter((e) => !e.activeAdmitted).length,
    activeRejectionsByReason: { BOTH_CORE_UNCERTAIN: 1 },
    counterfactualConvictionAdmitted: allMixedEvals.filter((e) => e.convictionAdmitted).length,
    counterfactualConvictionRejected: allMixedEvals.filter((e) => !e.convictionAdmitted).length,
  })

  // 5) Malformed rows (tampered flag or non-boolean flag) fail closed.
  const tamperedFlagRow = {
    ...p2Off.row,
    document_json: JSON.stringify({
      ...p2Off.doc,
      strategyDecision: {
        ...p2Off.doc.strategyDecision,
        featureFlags: { ...convFlags, schemaVersion: entryFeatureFlagsVersion },
      },
    }),
  }
  const nonBoolFlagRow = {
    ...p2On.row,
    document_json: JSON.stringify({
      ...p2On.doc,
      strategyDecision: {
        ...p2On.doc.strategyDecision,
        featureFlags: { ...convFlags, schemaVersion: entryFeatureFlagsVersion, xenonRollingConvictionMode: 'true' },
      },
    }),
  }
  for (const badRow of [tamperedFlagRow, nonBoolFlagRow]) {
    expect(projectAuditDecisionRow(badRow, account, date)).toMatchObject({
      verified: false,
      jevEvaluations: [],
      entries: [],
      skippedEntries: [],
    })
  }
  const badReport = await runReport(account, [tamperedFlagRow, nonBoolFlagRow])
  expect(badReport.session.unverifiedDecisions).toBe(2)
  expect(badReport.session.jevEvaluations ?? []).toEqual([])
}, 30_000)

const buildXenonAuditTestHarness = async () => {
  const { OrderSide: BrokerOrderSide, OrderStatus: BrokerOrderStatus } = await import('@/src/broker/alpaca/model')
  const { normalizeSnapshot } = await import('@/src/reconciliation/broker-normalization')
  const { normalizationFixture } = await import('@/src/reconciliation/broker-normalization.test-support')
  const { CycleState } = await import('@/src/cycle/model')
  const { makeInitialCycle } = await import('@/src/cycle/store/decisions')
  const { DecisionConstruction } = await import('@/src/decision-construction')
  const { Authority, KillState } = await import('@/src/execution/contracts')
  const { legacyAuthorityStateSchemaVersion } = await import('@/src/execution/legacy-wire')
  const { strategyExecutionRiskPolicy } = await import('@/src/execution/risk-policy')
  const { entryFeatureFlagsVersion, resolveBaynFeatureFlagsOverride } = await import('@/src/feature-flags/catalog')
  const { canonicalHashV1Result } = await import('@/src/hash')
  const { IntradaySnapshotPurpose } = await import('@/src/market-data/intraday/model')
  const { regularEquitySessions } = await import('@/src/market-hours')
  const { buildCompiledCycleDecision } = await import('@/src/observe-composition/decision-builder')
  const { quantityScale } = await import('@/src/quantity')
  const { reconciledStateHash } = await import('@/src/reconciliation/broker-model')
  const { constructExecutionDecision, constructObserveShadowDecision } = await import('@/src/shadow-decision')
  const { decodeExecutionDecisionDocument } = await import('@/src/shadow-decision-contract')
  const { makeJevStrategyRuntime } = await import('@/src/strategy')
  const { makeIntradayMomentumTestSnapshot } = await import('@/src/strategy/intraday-momentum/test-support')
  const { streamingFixtureFromRaw, streamingFixtureRequest } = await import('@/src/testing/streaming-market-fixture')
  const { provenance } = await import('@/src/testing/runtime-fixtures')
  const { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } =
    await import('@/src/jev/batch')
  const { decideJevEntry } = await import('@/src/jev/decision')
  const { makeJevEvaluationReceipt, JevOutcome } = await import('@/src/jev/evidence')
  const { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } =
    await import('@/src/jev/native.test-support')
  const { makeJevObservation, ownJevObservation } = await import('@/src/jev/observation')
  const { decodeJevPortfolio, JevPurpose } = await import('@/src/jev/portfolio')
  const { candidateJevProtocolV59Document, candidateJevProtocolV60Document } = await import('@/src/jev/protocol')
  const { makeJevResolution, JevResolutionStatus } = await import('@/src/jev/resolution')
  const { compileJevEntry, jevPricingQuery } = await import('@/src/jev/runtime')
  const { prepareJevTradingSignalBatch } = await import('@/src/jev/trading-signals')
  const { buildV59XenonJevRequestFromEntryInput } = await import('@/src/jev/v59-xenon-candidate-request')
  const { makeV59Response, v59SessionFixture } = await import('@/src/jev/v59-xenon-cutover.test-support')
  const { originatingXenonDecisionMinute, xenonEntryOrdersWithFeatures } = await import('@/src/jev/xenon-signals')
  const { renderAuditJson, renderAuditMarkdown } = await import('@/tools/reports/live-profitability/render')

  const { calendar, sessionDate: date } = streamingFixtureRequest()
  const openMs = Date.parse(regularEquitySessions(calendar).find((entry) => entry.date === date)!.openAt)
  const equityMicros = '93005280000'
  const defaultBpMicros = '372021120000'

  type HeldPositionSpec = {
    readonly symbol: string
    readonly quantityAtoms: string
    readonly marketPriceMicros: string
    readonly stopPriceMicros: string
    readonly stopLimitPriceMicros: string
    readonly profitLimitPriceMicros: string
  }

  const makeRow = async (options: {
    readonly protocolDoc: typeof candidateJevProtocolV59Document | typeof candidateJevProtocolV60Document
    readonly minute: number
    readonly seedHex: string
    readonly featureFlags?: ReturnType<typeof resolveBaynFeatureFlagsOverride> | undefined
    readonly buyingPowerMicros?: string
    readonly heldPositions?: readonly HeldPositionSpec[]
    readonly filledSymbol?: string
    readonly vetoFirst?: boolean
    readonly weakFirst?: boolean
  }) => {
    const origin = originatingXenonDecisionMinute(options.minute, 2, options.protocolDoc) ?? options.minute
    const observedAt = new Date(openMs + (options.minute + 1) * 60_000 + 1_000).toISOString()
    const basePortfolio = xenonOpeningPortfolioAt(observedAt)
    const account = basePortfolio.brokerState.account.accountId
    const buyingPowerMicros = options.buyingPowerMicros ?? defaultBpMicros
    const held = options.heldPositions ?? []
    const positions = held.map((p) => {
      const qty = BigInt(p.quantityAtoms)
      const price = BigInt(p.marketPriceMicros)
      const mv = (qty * price) / quantityScale
      return {
        schemaVersion: 'bayn.position.v2' as const,
        accountId: account,
        symbol: p.symbol,
        quantityAtoms: p.quantityAtoms,
        averageEntryPriceMicros: p.marketPriceMicros,
        costBasisMicros: mv.toString(),
        marketPriceMicros: p.marketPriceMicros,
        marketValueMicros: mv.toString(),
        unrealizedPnlMicros: '0',
        observedAt,
      }
    })
    const normalizedHeld =
      held.length === 0
        ? undefined
        : (() => {
            const seed = normalizationFixture(held.length)
            const bindings = seed.bindings.map((binding, idx) => {
              const p = held[idx]!
              const qty = BigInt(p.quantityAtoms)
              const absQty = (qty < 0n ? -qty : qty).toString()
              return {
                ...binding,
                symbol: p.symbol,
                quantityAtoms: absQty,
                protection: {
                  _tag: qty > 0n ? ('Bracket' as const) : ('EquityShortBracket' as const),
                  stopPriceMicros: p.stopPriceMicros,
                  stopLimitPriceMicros: p.stopLimitPriceMicros,
                  profitLimitPriceMicros: p.profitLimitPriceMicros,
                },
              }
            })
            const rows = seed.snapshot.history.orders.rows.map((observed, idx) => {
              const p = held[idx]!
              const qty = BigInt(p.quantityAtoms)
              const absQty = (qty < 0n ? -qty : qty).toString()
              const entrySide = qty > 0n ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
              const exitSide = qty > 0n ? BrokerOrderSide.Sell : BrokerOrderSide.Buy
              const children = (observed.value.legs ?? []).map((child, j) => ({
                ...child,
                accountId: account,
                symbol: p.symbol,
                side: exitSide,
                quantityAtoms: absQty,
                status: j === 0 ? BrokerOrderStatus.Held : BrokerOrderStatus.New,
                limitPriceMicros: j === 0 ? p.stopLimitPriceMicros : p.profitLimitPriceMicros,
                ...(j === 0 ? { stopPriceMicros: p.stopPriceMicros } : {}),
                createdAt: observedAt,
                updatedAt: observedAt,
                submittedAt: observedAt,
                observedAt,
              }))
              return {
                ...observed,
                evidence: { ...observed.evidence, observedAt },
                value: {
                  ...observed.value,
                  accountId: account,
                  symbol: p.symbol,
                  side: entrySide,
                  status: BrokerOrderStatus.Filled,
                  quantityAtoms: absQty,
                  filledQuantityAtoms: absQty,
                  legs: children,
                  createdAt: observedAt,
                  updatedAt: observedAt,
                  submittedAt: observedAt,
                  filledAt: observedAt,
                  observedAt,
                },
              }
            })
            return Result.getOrThrow(
              normalizeSnapshot(
                {
                  ...seed.snapshot,
                  account: { ...seed.snapshot.account, value: { ...seed.snapshot.account.value, id: account } },
                  history: { ...seed.snapshot.history, orders: { ...seed.snapshot.history.orders, rows } },
                },
                bindings,
              ),
            )
          })()
    const orders =
      normalizedHeld === undefined
        ? []
        : normalizedHeld.orderEvents
            .map((event) => ({ ...event.order, schemaVersion: 'bayn.order.v3' as const }))
            .toSorted((a, b) => (a.brokerOrderId < b.brokerOrderId ? -1 : a.brokerOrderId > b.brokerOrderId ? 1 : 0))
    const brokerStateBase = {
      ...basePortfolio.brokerState,
      account: {
        ...basePortfolio.brokerState.account,
        equityMicros,
        cashMicros: equityMicros,
        buyingPowerMicros,
        observedAt,
      },
      positions,
      positionsObservedAt: observedAt,
      orders,
      ordersObservedAt: observedAt,
      unknownOrderCount: 0,
    }
    const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
    const brokerState = {
      ...brokerStateBase,
      reconciliation: {
        ...brokerStateBase.reconciliation,
        expectedHash: stateHash,
        observedHash: stateHash,
        reconciledAt: observedAt,
      },
    }
    const portfolio = Result.getOrThrow(
      decodeJevPortfolio({ purpose: JevPurpose.Entry, brokerState, concurrentDisjointPositions: true }),
    )
    const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, options.protocolDoc)
    const values = (n: number) => Object.fromEntries(query.candidateSymbols.map((s) => [s, n]))
    const raw = makeIntradayMomentumTestSnapshot(protocol, query, values(0.002), 100, values(10_000))
    const endClose = 100.5
    const { snapshot } = streamingFixtureFromRaw(
      {
        ...raw,
        trades: [
          ...raw.trades.map((trade) => ({
            ...trade,
            price: endClose,
            eventAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
            ingestedAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
          })),
          ...raw.trades.map((trade) => ({
            ...trade,
            price: endClose,
            sourceOffset: String(Number(trade.sourceOffset) + raw.trades.length),
          })),
        ],
        quotes: raw.quotes.map((quote) => ({ ...quote, bidPrice: 100.49, askPrice: 100.51 })),
        bars: raw.bars.map((bar) => ({
          ...bar,
          close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : endClose,
          volume: 50_000,
        })),
      },
      query,
    )
    const { xenonHistory, equityShortEligibility } = v59SessionFixture(
      query.candidateSymbols,
      account,
      observedAt,
      openMs,
      true,
      true,
    )
    const draft = nativeJevCycleDraft(protocol, calendar, account, options.seedHex.repeat(64))
    const obs = Result.getOrThrow(
      makeJevObservation({
        cycleId: draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        xenonHistory,
        equityShortEligibility,
        ...(options.filledSymbol === undefined ? {} : { xenonFilledSymbols: [options.filledSymbol] }),
      }),
    )
    const owned = Result.getOrThrow(ownJevObservation(obs.payload))
    const signalOptions = options.featureFlags === undefined ? undefined : { featureFlags: options.featureFlags }
    const orderContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(owned.verified, { graceMinutes: 2, ...signalOptions }),
    )
    const firstSymbol = orderContexts[0]?.order.symbol
    const expiresAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString()
    const prepared = Result.getOrThrow(
      prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8, signalOptions),
    )
    const weakOverrides = {
      catalyst: 0.4,
      excursion: 0.45,
      scoreProbs: { '0': 0.05, '1': 0.1, '2': 0.45, '3': 0.25, '4': 0.15 },
    }
    const candidates = prepared.plan.candidates.map((candidate) => {
      if (candidate.status === JevCandidatePlanStatus.Excluded) {
        return { status: JevCandidateResultStatus.Excluded, symbol: candidate.symbol }
      }
      const req = candidate.request
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
      const v59Req = built.jevRequest as Parameters<typeof makeV59Response>[0]
      const startedAt = new Date(Date.parse(observedAt) + 10).toISOString()
      const completedAt = new Date(Date.parse(observedAt) + 100).toISOString()
      const handoffMaterial = {
        schemaVersion: 'bayn.entry-handoff.v6' as const,
        requestId: req.requestId,
        inputHash: req.requestHash,
        visualRequestHash: built.chartHash,
        recordedAt: startedAt,
        disposition: { status: 'READY' as const, jevRequest: v59Req, jevRequestHash: built.jevRequestHash },
      }
      const handoff = { ...handoffMaterial, handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)) }
      const v59Resp =
        options.vetoFirst === true && candidate.symbol === firstSymbol
          ? makeV59Response(v59Req, { exhaustionChase: 0.9 })
          : options.weakFirst === true && candidate.symbol === firstSymbol
            ? makeV59Response(v59Req, weakOverrides)
            : makeV59Response(v59Req)
      const jev = {
        status: 'RECEIVED' as const,
        inference: {
          requestHash: built.jevRequestHash,
          responseHash: Result.getOrThrow(canonicalHashV1Result(v59Resp)),
          startedAt,
          completedAt,
          response: v59Resp,
        },
      }
      const receipt = Result.getOrThrow(
        makeJevEvaluationReceipt(req, {
          schemaVersion: 'bayn.jev-evaluation-receipt.v3',
          requestId: req.requestId,
          startedAt,
          completedAt,
          outcome: { status: JevOutcome.Completed, completion: { handoff, completedAt, jev } },
        }),
      )
      const resolution = Result.getOrThrow(
        makeJevResolution(req, receipt, {
          schemaVersion: 'bayn.jev-evaluation-resolution.v1',
          requestId: req.requestId,
          status: JevResolutionStatus.Recorded,
          receiptHash: receipt.receiptHash,
        }),
      )
      return {
        status: JevCandidateResultStatus.Resolved,
        symbol: candidate.symbol,
        requestId: req.requestId,
        receipt,
        resolution,
      }
    })
    const decidedAt = new Date(Date.parse(observedAt) + 200).toISOString()
    const batchResult = Result.getOrThrow(
      makeJevBatchResult(prepared.plan, {
        schemaVersion: 'bayn.jev-batch-result.v1',
        batchId: prepared.plan.batchId,
        completedAt: decidedAt,
        candidates,
      }),
    )
    const evidenceObj = { observation: obs.payload, batchPlan: prepared.plan, batchResult, decidedAt }
    const target = Result.getOrThrow(decideJevEntry(evidenceObj, signalOptions))
    const pricing = (() => {
      if (target.selectedSymbols.length === 0) return snapshot
      const pricingQuery = Result.getOrThrow(
        jevPricingQuery(
          draft,
          protocol,
          calendar,
          decidedAt,
          target.selectedSymbols,
          IntradaySnapshotPurpose.EntryPricing,
        ),
      )
      const endMs = Date.parse(pricingQuery.rangeEndAt)
      const quotes = target.selectedSymbols.map((symbol) => {
        const quote = snapshot.latestQuotes[symbol]!
        const eventAt = new Date(endMs).toISOString()
        return {
          ...quote,
          eventAt,
          ingestedAt: eventAt,
          bidPrice: 100.49,
          askPrice: 100.51,
          bidSize: 5_000,
          askSize: 5_000,
        }
      })
      const trades = target.selectedSymbols.flatMap((symbol) => {
        const trade = snapshot.trades.find((entry) => entry.symbol === symbol)!
        return [-2_000, 100].map((relativeMs, idx) => {
          const eventAt = new Date(endMs + relativeMs).toISOString()
          return { ...trade, sourceOffset: String(idx + 1), eventAt, ingestedAt: eventAt, price: endClose }
        })
      })
      return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
    })()
    const compiled = Result.getOrThrow(compileJevEntry(target, snapshot, pricing))
    const strategy = makeJevStrategyRuntime(protocol, provenance)
    const policy = Result.getOrThrow(strategyExecutionRiskPolicy(account, strategy, BrokerEnvironment.Sandbox))
    const evaluatedAt = new Date(Date.parse(target.decidedAt) + 50).toISOString()
    const authority = {
      schemaVersion: legacyAuthorityStateSchemaVersion,
      generationHash: target.evidence.observation.authorityGenerationHash,
      maximum: Authority.Execution,
      effective: Authority.Execution,
      kill: KillState.Clear,
      version: 1,
      updatedAt: evaluatedAt,
    }
    const reconciliation = {
      brokerState,
      ...(normalizedHeld?.protectionGroups === undefined ? {} : { protectionGroups: normalizedHeld.protectionGroups }),
      report: {
        reconciliation: brokerState.reconciliation,
        metrics: {
          brokerPollAgeMs: 0,
          oldestUnknownMutationAgeMs: 0,
          cashDifferenceMicros: '0',
          positionDifferenceMicros: '0',
          equityDifferenceMicros: '0',
          accountingExact: true,
          discrepancyCount: 0,
        },
      },
      riskContext: {
        tradingDate: date,
        authority,
        authorityObservedAt: evaluatedAt,
        unknownMutationCount: 0,
        dailyTradedNotionalMicros: '0',
        dayStartEquityMicros: equityMicros,
        peakEquityMicros: equityMicros,
      },
    }
    const rawDoc = await Effect.runPromise(
      buildCompiledCycleDecision(
        {
          authorityGenerationHash: authority.generationHash,
          cycle: { ...makeInitialCycle(draft, observedAt), state: CycleState.Active },
          executionModel: protocol.executionModel,
          policy,
          reconcile: Effect.succeed(reconciliation),
          strategy,
        },
        { authorityRequirement: Authority.Execution, documentMode: Authority.Execution },
        { ...compiled, signalDate: date },
        { schemaVersion: 'bayn.observe-decision-facts.v2', calendar: { value: calendar }, reconciliation, evaluatedAt },
      ).pipe(
        Effect.provideService(DecisionConstruction, {
          observe: constructObserveShadowDecision,
          execution: constructExecutionDecision,
        }),
      ),
    )
    const committed = Result.getOrThrow(decodeExecutionDecisionDocument(JSON.parse(JSON.stringify(rawDoc))))
    return {
      account,
      firstSymbol,
      firstOrders: orderContexts.map((ctx) => ({ symbol: ctx.order.symbol, side: ctx.order.side, tag: ctx.order.tag })),
      target,
      doc: committed,
      row: {
        source: 'entry' as const,
        key: committed.bindings.cycleId,
        cycle_id: committed.bindings.cycleId,
        decision_hash: committed.contentHash,
        created_at: new Date(committed.createdAt),
        document_json: JSON.stringify(committed),
      },
    }
  }

  const runReport = async (account: string, rows: readonly Awaited<ReturnType<typeof makeRow>>['row'][]) => {
    const refs = rows.map(({ document_json: _json, ...ref }) => ref)
    const sql = postgresQueryFixture(
      Object.assign(
        (parts: TemplateStringsArray, entryKeys?: unknown) => {
          const q = parts.join('?').trimStart()
          if (q.includes('FROM authority_generations')) return Effect.succeed([{ key: 'paper-fixture' }])
          if (q.startsWith('WITH bounds'))
            return Effect.succeed([
              { startAt: new Date(`${date}T04:00:00.000Z`), endAt: new Date(`${date}T23:00:00.000Z`) },
            ])
          if (q.startsWith('WITH cycles')) return Effect.succeed(refs)
          if (q.includes('AS document_json') && Array.isArray(entryKeys))
            return Effect.succeed(rows.filter(({ key }) => entryKeys.includes(key)))
          if (q.includes('count(*)::integer AS count FROM broker_events')) return Effect.succeed([{ count: 0 }])
          return Effect.succeed([])
        },
        { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
      ),
    )
    const { input } = await Effect.runPromise(readTimedProfitability(sql, account, [date], BrokerEnvironment.Sandbox))
    const decoded = Result.getOrThrow(decodeAuditInput(input))
    const analysis = analyzeProfitability(decoded)
    return {
      session: decoded.sessions[0]!,
      report: analysis.sessions[0]!,
      markdown: renderAuditMarkdown(analysis),
      json: renderAuditJson(analysis),
    }
  }

  return {
    date,
    candidateJevProtocolV59Document,
    candidateJevProtocolV60Document,
    entryFeatureFlagsVersion,
    resolveBaynFeatureFlagsOverride,
    makeRow,
    runReport,
  }
}

test('audits JEV_V60 ON (3x), JEV_V60 OFF (1x), and JEV_V59 guard end-to-end with distinct cohorts', async () => {
  const h = await buildXenonAuditTestHarness()
  const tripleOn = h.resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true })
  const tripleOff = h.resolveBaynFeatureFlagsOverride({ xenonTripleRisk: false })

  const cases = [
    {
      label: 'V60 ON',
      sleeve: 'JEV_V60' as const,
      protocolDoc: h.candidateJevProtocolV60Document,
      protocolHash: jevPrograms.JEV_V60.strategyProtocol,
      featureFlags: tripleOn,
      seedHex: '1',
    },
    {
      label: 'V60 OFF (explicit)',
      sleeve: 'JEV_V60' as const,
      protocolDoc: h.candidateJevProtocolV60Document,
      protocolHash: jevPrograms.JEV_V60.strategyProtocol,
      featureFlags: tripleOff,
      seedHex: '2',
    },
    {
      label: 'V60 OFF (omitted)',
      sleeve: 'JEV_V60' as const,
      protocolDoc: h.candidateJevProtocolV60Document,
      protocolHash: jevPrograms.JEV_V60.strategyProtocol,
      featureFlags: undefined,
      seedHex: '3',
    },
    {
      label: 'V59 guard',
      sleeve: 'JEV_V59' as const,
      protocolDoc: h.candidateJevProtocolV59Document,
      protocolHash: jevPrograms.JEV_V59.strategyProtocol,
      featureFlags: undefined,
      seedHex: '4',
    },
  ]

  const qtyByLabel = new Map<string, bigint>()
  for (const c of cases) {
    const built = await h.makeRow({
      protocolDoc: c.protocolDoc,
      minute: 90,
      seedHex: c.seedHex,
      featureFlags: c.featureFlags,
    })
    const proj = projectAuditDecisionRow(built.row, built.account, h.date)
    expect(proj.verified).toBe(true)
    expect(proj.entries).toHaveLength(1)
    const entry = proj.entries[0]!
    expect(entry.sleeve).toBe(c.sleeve)
    expect(entry.xenonTag).toBeDefined()
    expect(entry.barCloseAt).toBeDefined()
    expect(entry.decidedAt).toBeDefined()
    expect(entry.riskExpiresAt).toBeDefined()
    expect(proj.jevEvaluations.length).toBeGreaterThanOrEqual(2)
    expect(proj.jevEvaluations.every((e) => e.admissionMode === 'VETO_ONLY')).toBe(true)
    qtyByLabel.set(c.label, BigInt(entry.quantityAtoms))

    const out = await h.runReport(built.account, [built.row])
    expect(out.report.strategyProtocolHashes).toEqual([c.protocolHash])
    expect(out.report.bySleeve.map((row) => row.sleeve)).toEqual([c.sleeve])
    expect((out.report.byTag ?? []).length).toBeGreaterThan(0)
    expect(out.report.xenonAttribution?.jevFilter?.activePolicy).toBe('VETO_ONLY')
    expect(out.report.executionLatency).toBeDefined()
    expect(out.markdown).toContain(c.sleeve)
    expect(out.markdown).toContain('### Xenon Matched-Decision Attribution')
    expect(JSON.parse(out.json).sessions[0].strategyProtocolHashes).toEqual([c.protocolHash])
  }

  const v60OnQty = qtyByLabel.get('V60 ON')!
  const v60OffQty = qtyByLabel.get('V60 OFF (explicit)')!
  const v60OmitQty = qtyByLabel.get('V60 OFF (omitted)')!
  const v59Qty = qtyByLabel.get('V59 guard')!
  expect(v60OffQty).toBe(v59Qty)
  expect(v60OmitQty).toBe(v59Qty)
  expect(v60OnQty).toBeGreaterThan(v60OffQty * 2n)
  expect(v60OnQty).toBeLessThanOrEqual(v60OffQty * 3n + 3_000_000_000n)
}, 60_000)

test('attributes JEV_V60 skipped entries, 3x vs 1x headroom boundaries, flags, and malformed flag failure', async () => {
  const h = await buildXenonAuditTestHarness()
  const tripleOn = h.resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true })
  const tripleOff = h.resolveBaynFeatureFlagsOverride({ xenonTripleRisk: false })
  const convFlags = h.resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true, xenonRollingConvictionMode: true })
  const singleLegFlags = h.resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true, xenonP2SingleLegPerWindow: true })

  // 1) Veto + basket unpaired: 3x plannedNotionalMicros vs 1x plannedNotionalMicros.
  const vetoOn = await h.makeRow({
    protocolDoc: h.candidateJevProtocolV60Document,
    minute: 1,
    seedHex: 'a',
    featureFlags: tripleOn,
    vetoFirst: true,
  })
  const vetoOff = await h.makeRow({
    protocolDoc: h.candidateJevProtocolV60Document,
    minute: 1,
    seedHex: 'b',
    featureFlags: tripleOff,
    vetoFirst: true,
  })
  const vetoOnProj = projectAuditDecisionRow(vetoOn.row, vetoOn.account, h.date)
  const vetoOffProj = projectAuditDecisionRow(vetoOff.row, vetoOff.account, h.date)
  expect(vetoOnProj.verified).toBe(true)
  expect(vetoOffProj.verified).toBe(true)
  expect(vetoOnProj.skippedEntries.every((s) => s.sleeve === 'JEV_V60')).toBe(true)
  expect(new Set(vetoOnProj.skippedEntries.map((s) => s.reason))).toContain(EntrySkipReason.JevVeto)
  expect(new Set(vetoOnProj.skippedEntries.map((s) => s.reason))).toContain(EntrySkipReason.BasketUnpaired)
  const onSkipNotional = BigInt(
    vetoOnProj.skippedEntries.find((s) => s.symbol === vetoOn.firstSymbol)!.plannedNotionalMicros!,
  )
  const offSkipNotional = BigInt(
    vetoOffProj.skippedEntries.find((s) => s.symbol === vetoOff.firstSymbol)!.plannedNotionalMicros!,
  )
  expect(onSkipNotional).toBe(offSkipNotional * 3n)

  // Rolling entries get the same protocol-bound plan as the opening entries.
  const rollingSkip = async (triple: boolean) => {
    const leg = await h.makeRow({
      protocolDoc: h.candidateJevProtocolV60Document,
      minute: 90,
      seedHex: triple ? '6' : '7',
      featureFlags: triple ? tripleOn : tripleOff,
      vetoFirst: true,
    })
    const projection = projectAuditDecisionRow(leg.row, leg.account, h.date)
    expect(projection.verified).toBe(true)
    const skipped = projection.skippedEntries.find((s) => s.symbol === leg.firstSymbol)
    expect(skipped?.sleeve).toBe('JEV_V60')
    expect(skipped?.reason).toBe(EntrySkipReason.JevVeto)
    return BigInt(skipped!.plannedNotionalMicros!)
  }
  expect(await rollingSkip(true)).toBe(3n * (await rollingSkip(false)))

  // 2) Open-risk headroom boundary (~500bp held stop risk on the filled opening hedge leg):
  // OFF hits 375bp cap -> InsufficientHeadroom; ON admits 3x because 500bp < 1,125bp.
  const hedgeLeg = vetoOff.firstOrders.find((order) => order.tag === 'F1_MEGA_HEDGE') ?? vetoOff.firstOrders[0]!
  const makeHeldForOpenRisk = (stopDistMicros: bigint, shares: bigint) => {
    const qtyAtoms = (hedgeLeg.side === 'SHORT' ? -shares : shares) * 1_000_000_000n
    const entryMicros = 100_500_000n
    const stopMicros = hedgeLeg.side === 'SHORT' ? entryMicros + stopDistMicros : entryMicros - stopDistMicros
    const profitMicros = hedgeLeg.side === 'SHORT' ? 80_000_000n : 120_000_000n
    return [
      {
        symbol: hedgeLeg.symbol,
        quantityAtoms: qtyAtoms.toString(),
        marketPriceMicros: entryMicros.toString(),
        stopPriceMicros: stopMicros.toString(),
        stopLimitPriceMicros: stopMicros.toString(),
        profitLimitPriceMicros: profitMicros.toString(),
      },
    ]
  }
  // 100 shares * $46.50 = $4,650 (~500bp of $93,005.28)
  const held500bp = makeHeldForOpenRisk(46_500_000n, 100n)
  const riskOff = await h.makeRow({
    protocolDoc: h.candidateJevProtocolV60Document,
    minute: 1,
    seedHex: 'c',
    featureFlags: tripleOff,
    filledSymbol: hedgeLeg.symbol,
    heldPositions: held500bp,
  })
  const riskOn = await h.makeRow({
    protocolDoc: h.candidateJevProtocolV60Document,
    minute: 1,
    seedHex: 'd',
    featureFlags: tripleOn,
    filledSymbol: hedgeLeg.symbol,
    heldPositions: held500bp,
  })
  const riskOffProj = projectAuditDecisionRow(riskOff.row, riskOff.account, h.date)
  const riskOnProj = projectAuditDecisionRow(riskOn.row, riskOn.account, h.date)
  expect(riskOffProj.verified).toBe(true)
  expect(riskOnProj.verified).toBe(true)
  expect(riskOffProj.entries).toHaveLength(0)
  expect(riskOffProj.skippedEntries.length).toBeGreaterThan(0)
  expect(
    riskOffProj.skippedEntries.every(
      (s) => s.sleeve === 'JEV_V60' && s.reason === EntrySkipReason.InsufficientHeadroom,
    ),
  ).toBe(true)
  expect(riskOnProj.entries).toHaveLength(1)
  expect(riskOnProj.entries[0]?.sleeve).toBe('JEV_V60')

  // >1,125bp open risk (200 shares * $56.00 = $11,200, ~1,204bp of $93,005.28): V60 ON also rejects as InsufficientHeadroom.
  const held1200bp = makeHeldForOpenRisk(56_000_000n, 200n)
  const overCapOn = await h.makeRow({
    protocolDoc: h.candidateJevProtocolV60Document,
    minute: 1,
    seedHex: 'e',
    featureFlags: tripleOn,
    filledSymbol: hedgeLeg.symbol,
    heldPositions: held1200bp,
  })
  const overCapProj = projectAuditDecisionRow(overCapOn.row, overCapOn.account, h.date)
  expect(overCapProj.entries).toHaveLength(0)
  expect(overCapProj.skippedEntries.length).toBeGreaterThan(0)
  expect(
    overCapProj.skippedEntries.every(
      (s) => s.sleeve === 'JEV_V60' && s.reason === EntrySkipReason.InsufficientHeadroom,
    ),
  ).toBe(true)
  const overCapSkip = overCapProj.skippedEntries.find((s) => s.symbol !== hedgeLeg.symbol)!
  const vetoOnMatchingSkip = vetoOnProj.skippedEntries.find((s) => s.symbol === overCapSkip.symbol)!
  expect(BigInt(overCapSkip.plannedNotionalMicros!)).toBe(BigInt(vetoOnMatchingSkip.plannedNotionalMicros!))

  // 3) Versioned flags on V60: conviction (P2_MID -> CONVICTION, F1 -> VETO_ONLY), single-leg P2 drops 2nd leg.
  const p2Conv = await h.makeRow({
    protocolDoc: h.candidateJevProtocolV60Document,
    minute: 90,
    seedHex: 'f',
    featureFlags: convFlags,
    weakFirst: true,
  })
  const p2ConvProj = projectAuditDecisionRow(p2Conv.row, p2Conv.account, h.date)
  expect(p2ConvProj.verified).toBe(true)
  expect(p2ConvProj.jevEvaluations.every((e) => e.admissionMode === 'CONVICTION')).toBe(true)
  expect(p2ConvProj.jevEvaluations.find((e) => e.symbol === p2Conv.firstSymbol)).toMatchObject({
    admissionMode: 'CONVICTION',
    activeAdmitted: false,
    activeReason: 'BOTH_CORE_UNCERTAIN',
  })

  const f1Conv = await h.makeRow({
    protocolDoc: h.candidateJevProtocolV60Document,
    minute: 1,
    seedHex: '1',
    featureFlags: convFlags,
    weakFirst: true,
  })
  const f1ConvProj = projectAuditDecisionRow(f1Conv.row, f1Conv.account, h.date)
  expect(f1ConvProj.verified).toBe(true)
  expect(f1ConvProj.jevEvaluations.every((e) => e.admissionMode === 'VETO_ONLY')).toBe(true)

  const p2Single = await h.makeRow({
    protocolDoc: h.candidateJevProtocolV60Document,
    minute: 90,
    seedHex: '2',
    featureFlags: singleLegFlags,
  })
  const p2SingleProj = projectAuditDecisionRow(p2Single.row, p2Single.account, h.date)
  expect(p2SingleProj.verified).toBe(true)
  expect(p2SingleProj.jevEvaluations.length).toBeGreaterThanOrEqual(2)
  expect(p2SingleProj.jevEvaluations.some((e) => e.basketDroppedReason !== null)).toBe(true)

  // 4) Tampered featureFlags on V60 fails closed.
  const tamperedV60 = {
    ...vetoOff.row,
    document_json: JSON.stringify({
      ...vetoOff.doc,
      strategyDecision: {
        ...vetoOff.doc.strategyDecision,
        featureFlags: { ...tripleOn, schemaVersion: h.entryFeatureFlagsVersion },
      },
    }),
  }
  expect(projectAuditDecisionRow(tamperedV60, vetoOff.account, h.date)).toMatchObject({
    verified: false,
    jevEvaluations: [],
    entries: [],
    skippedEntries: [],
  })
}, 60_000)

const makeAuditRollingScenarioHelper = async () => {
  const { makeV59Response, v59SessionFixture } = await import('@/src/jev/v59-xenon-cutover.test-support')
  const { buildV59XenonJevRequestFromEntryInput } = await import('@/src/jev/v59-xenon-candidate-request')
  const { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } =
    await import('@/src/jev/batch')
  const { pickJevTradingSignalOptions, prepareJevTradingSignalBatch } = await import('@/src/jev/trading-signals')
  const { makeJevEvaluationReceipt, JevOutcome } = await import('@/src/jev/evidence')
  const { makeJevResolution, JevResolutionStatus } = await import('@/src/jev/resolution')
  const { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } =
    await import('@/src/jev/native.test-support')
  const { makeJevObservation, ownJevObservation } = await import('@/src/jev/observation')
  const { JevPurpose, decodeJevPortfolio } = await import('@/src/jev/portfolio')
  const { candidateJevProtocolV59Document } = await import('@/src/jev/protocol')
  const { resolveBaynFeatureFlagsOverride } = await import('@/src/feature-flags/catalog')
  const { makeIntradayMomentumTestSnapshot } = await import('@/src/strategy/intraday-momentum/test-support')
  const { streamingFixtureFromRaw, streamingFixtureRequest } = await import('@/src/testing/streaming-market-fixture')
  const { canonicalHashV1Result } = await import('@/src/hash')
  const { decideJevEntry } = await import('@/src/jev/decision')
  const { matchedCommittedTargetFixture } = await import('@/src/intraday-replay/matched-entry.test-support')
  const { regularEquitySessions } = await import('@/src/market-hours')
  const { jevPricingQuery } = await import('@/src/jev/runtime')
  const { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute, xenonEntryOrdersWithFeatures } =
    await import('@/src/jev/xenon-signals')
  const { legacyFillSchemaVersion, legacyOrderV2SchemaVersion } = await import('@/src/execution/legacy-wire')
  const { TimeInForce } = await import('@/src/execution/contracts')
  type Fill = import('@/src/execution/contracts').Fill
  type Order = import('@/src/execution/contracts').Order
  type BaynFeatureFlags = import('@/src/feature-flags/catalog').BaynFeatureFlags
  type SessionClosedRoundTrip = import('@/src/jev/session-reentry-policy').SessionClosedRoundTrip

  const { calendar, sessionDate: date } = streamingFixtureRequest()
  const openMs = Date.parse(regularEquitySessions(calendar).find((entry) => entry.date === date)!.openAt)
  const minuteIso = (minute: number, extraMs = 0) => new Date(openMs + minute * 60_000 + extraMs).toISOString()

  const makeFill = (overrides: {
    readonly fillId: string
    readonly brokerOrderId: string
    readonly accountId: string
    readonly symbol: string
    readonly side: OrderSide
    readonly quantityAtoms?: string
    readonly priceAtoms?: string
    readonly occurredAt: string
  }): Fill => ({
    schemaVersion: legacyFillSchemaVersion,
    accountId: overrides.accountId,
    fillId: overrides.fillId,
    brokerOrderId: overrides.brokerOrderId,
    clientOrderId: `client-${overrides.brokerOrderId}`,
    symbol: overrides.symbol,
    side: overrides.side,
    quantityAtoms: overrides.quantityAtoms ?? '10000000000',
    priceAtoms: overrides.priceAtoms ?? '100000000000',
    feeMicros: '0',
    occurredAt: overrides.occurredAt,
  })

  const makeOrder = (overrides: {
    readonly brokerOrderId: string
    readonly accountId: string
    readonly symbol: string
    readonly side: OrderSide
    readonly quantityAtoms?: string
    readonly observedAt: string
  }): Order => {
    const quantityAtoms = overrides.quantityAtoms ?? '10000000000'
    return {
      schemaVersion: legacyOrderV2SchemaVersion,
      accountId: overrides.accountId,
      brokerOrderId: overrides.brokerOrderId,
      clientOrderId: `client-${overrides.brokerOrderId}`,
      symbol: overrides.symbol,
      side: overrides.side,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms,
      filledQuantityAtoms: quantityAtoms,
      limitPriceMicros: '100000000',
      status: OrderStatus.Filled,
      observedAt: overrides.observedAt,
    }
  }

  const runReport = async (
    account: string,
    rows: readonly {
      readonly source: 'entry'
      readonly key: string
      readonly cycle_id: string
      readonly decision_hash: string
      readonly created_at: Date
      readonly document_json: string
    }[],
  ) => {
    const refs = rows.map(({ document_json: _json, ...ref }) => ref)
    const sql = postgresQueryFixture(
      Object.assign(
        (parts: TemplateStringsArray, entryKeys?: unknown) => {
          const q = parts.join('?').trimStart()
          if (q.includes('FROM authority_generations')) return Effect.succeed([{ key: 'paper-fixture' }])
          if (q.startsWith('WITH bounds'))
            return Effect.succeed([
              { startAt: new Date(`${date}T04:00:00.000Z`), endAt: new Date(`${date}T23:00:00.000Z`) },
            ])
          if (q.startsWith('WITH cycles')) return Effect.succeed(refs)
          if (q.includes('AS document_json') && Array.isArray(entryKeys))
            return Effect.succeed(rows.filter(({ key }) => entryKeys.includes(key)))
          if (q.includes('count(*)::integer AS count FROM broker_events')) return Effect.succeed([{ count: 0 }])
          return Effect.succeed([])
        },
        { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
      ),
    )
    const { input } = await Effect.runPromise(readTimedProfitability(sql, account, [date], BrokerEnvironment.Sandbox))
    const decoded = Result.getOrThrow(decodeAuditInput(input))
    return { session: decoded.sessions[0]!, report: analyzeProfitability(decoded).sessions[0]! }
  }

  const makeRow = async (options: {
    readonly protocolDocument?: typeof candidateJevProtocolV59Document | typeof candidateJevProtocolV58Document
    readonly minute: number
    readonly seedHex: string
    readonly lookbackDeltaBps?: number
    readonly atr10RangeBpsBySymbol?: Readonly<Record<string, number>>
    readonly extraOrders?: (accountId: string) => readonly Order[]
    readonly featureFlags?: BaynFeatureFlags
    readonly sessionFills?: (accountId: string) => readonly Fill[]
    readonly sessionClosedRoundTrips?: readonly SessionClosedRoundTrip[]
    readonly vetoSymbols?: readonly string[]
  }) => {
    const proto = options.protocolDocument ?? candidateJevProtocolV59Document
    const origin = originatingXenonDecisionMinute(options.minute, 2, proto) ?? options.minute
    const observedAt = minuteIso(options.minute + 1, 1_000)
    const basePortfolio = xenonOpeningPortfolioAt(observedAt)
    const account = basePortfolio.brokerState.account.accountId
    const extraOrders = options.extraOrders?.(account) ?? []
    let portfolio = basePortfolio
    if (extraOrders.length > 0) {
      const state = {
        ...basePortfolio.brokerState,
        orders: [...basePortfolio.brokerState.orders, ...extraOrders],
      }
      const hash = Result.getOrThrow(reconciledStateHash(state))
      portfolio = Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Entry,
          ...(basePortfolio.concurrentDisjointPositions === true ? { concurrentDisjointPositions: true as const } : {}),
          brokerState: {
            ...state,
            reconciliation: { ...state.reconciliation, expectedHash: hash, observedHash: hash },
          },
        }),
      )
    }
    const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, proto)
    const values = (n: number) => Object.fromEntries(query.candidateSymbols.map((s) => [s, n]))
    const raw = makeIntradayMomentumTestSnapshot(protocol, query, values(0.002), 100, values(1_000))
    const deltaBps = options.lookbackDeltaBps ?? 50
    const endClose = Math.round(100 * (1 + deltaBps / 10_000) * 100) / 100
    const { snapshot } = streamingFixtureFromRaw(
      {
        ...raw,
        trades: [
          ...raw.trades.map((trade) => ({
            ...trade,
            price: endClose,
            eventAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
            ingestedAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
          })),
          ...raw.trades.map((trade) => ({
            ...trade,
            price: endClose,
            sourceOffset: String(Number(trade.sourceOffset) + raw.trades.length),
          })),
        ],
        quotes: raw.quotes.map((quote) => ({
          ...quote,
          bidPrice: Math.round((endClose - 0.01) * 100) / 100,
          askPrice: Math.round((endClose + 0.01) * 100) / 100,
        })),
        bars: raw.bars.map((bar) => ({
          ...bar,
          close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : endClose,
        })),
      },
      query,
    )
    const { xenonHistory, equityShortEligibility } = v59SessionFixture(
      query.candidateSymbols,
      account,
      observedAt,
      openMs,
      true,
      true,
    )
    if (options.atr10RangeBpsBySymbol !== undefined) {
      for (const day of xenonHistory) {
        for (const [sym, rangeBps] of Object.entries(options.atr10RangeBpsBySymbol)) {
          const stats = day.symbols[sym]
          if (stats !== undefined) day.symbols[sym] = { ...stats, rangeBps }
        }
      }
    }
    const draft = nativeJevCycleDraft(protocol, calendar, account, options.seedHex.repeat(64))
    const obs = Result.getOrThrow(
      makeJevObservation({
        cycleId: draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        xenonHistory,
        equityShortEligibility,
      }),
    )
    const owned = Result.getOrThrow(ownJevObservation(obs.payload))
    const sessionFills = options.sessionFills?.(account)
    const replayOptions = pickJevTradingSignalOptions({
      ...(options.featureFlags === undefined ? {} : { featureFlags: options.featureFlags }),
      ...(sessionFills === undefined ? {} : { sessionFills }),
      ...(options.sessionClosedRoundTrips === undefined
        ? {}
        : { sessionClosedRoundTrips: options.sessionClosedRoundTrips }),
    })
    const expiresAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString()
    const prepared = Result.getOrThrow(
      prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8, replayOptions),
    )
    const vetoSet = new Set(options.vetoSymbols ?? [])
    const candidates = prepared.plan.candidates.map((candidate) => {
      if (candidate.status === JevCandidatePlanStatus.Excluded) {
        return { status: JevCandidateResultStatus.Excluded, symbol: candidate.symbol }
      }
      const req = candidate.request
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
      const v59Req = built.jevRequest as Parameters<typeof makeV59Response>[0]
      const startedAt = new Date(Date.parse(observedAt) + 10).toISOString()
      const completedAt = new Date(Date.parse(observedAt) + 100).toISOString()
      const handoffMaterial = {
        schemaVersion: 'bayn.entry-handoff.v6' as const,
        requestId: req.requestId,
        inputHash: req.requestHash,
        visualRequestHash: built.chartHash,
        recordedAt: startedAt,
        disposition: { status: 'READY' as const, jevRequest: v59Req, jevRequestHash: built.jevRequestHash },
      }
      const handoff = { ...handoffMaterial, handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)) }
      const v59Resp = vetoSet.has(candidate.symbol)
        ? makeV59Response(v59Req, { exhaustionChase: 0.9 })
        : makeV59Response(v59Req)
      const jev = {
        status: 'RECEIVED' as const,
        inference: {
          requestHash: built.jevRequestHash,
          responseHash: Result.getOrThrow(canonicalHashV1Result(v59Resp)),
          startedAt,
          completedAt,
          response: v59Resp,
        },
      }
      const receipt = Result.getOrThrow(
        makeJevEvaluationReceipt(req, {
          schemaVersion: 'bayn.jev-evaluation-receipt.v3',
          requestId: req.requestId,
          startedAt,
          completedAt,
          outcome: { status: JevOutcome.Completed, completion: { handoff, completedAt, jev } },
        }),
      )
      const resolution = Result.getOrThrow(
        makeJevResolution(req, receipt, {
          schemaVersion: 'bayn.jev-evaluation-resolution.v1',
          requestId: req.requestId,
          status: JevResolutionStatus.Recorded,
          receiptHash: receipt.receiptHash,
        }),
      )
      return {
        status: JevCandidateResultStatus.Resolved,
        symbol: candidate.symbol,
        requestId: req.requestId,
        receipt,
        resolution,
      }
    })
    const decidedAt = new Date(Date.parse(observedAt) + 200).toISOString()
    const batchResult = Result.getOrThrow(
      makeJevBatchResult(prepared.plan, {
        schemaVersion: 'bayn.jev-batch-result.v1',
        batchId: prepared.plan.batchId,
        completedAt: decidedAt,
        candidates,
      }),
    )
    const evidenceObj = { observation: obs.payload, batchPlan: prepared.plan, batchResult, decidedAt }
    const target = Result.getOrThrow(decideJevEntry(evidenceObj, replayOptions))
    const pricing =
      target.selectedSymbols.length > 0
        ? streamingFixtureFromRaw(
            snapshot,
            Result.getOrThrow(jevPricingQuery(draft, protocol, calendar, decidedAt, target.selectedSymbols)),
          ).snapshot
        : snapshot
    const committed = await Effect.runPromise(
      matchedCommittedTargetFixture(
        { observation: obs, snapshot, portfolio, protocol, draft },
        target,
        '100000000000',
        pricing,
        6,
        1,
      ),
    )
    const basePlanOrders = Result.getOrThrow(xenonEntryOrdersWithFeatures(owned.verified, { graceMinutes: 2 }))
    return {
      account,
      doc: committed,
      target,
      obs,
      owned,
      basePlanOrders,
      row: {
        source: 'entry' as const,
        key: committed.bindings.cycleId,
        cycle_id: committed.bindings.cycleId,
        decision_hash: committed.contentHash,
        created_at: new Date(committed.createdAt),
        document_json: JSON.stringify(committed),
      },
    }
  }

  const runFallback = (built: Awaited<ReturnType<typeof makeRow>>) => {
    const plannedSymbols = new Set(built.doc.targetPlan.intentTargets.map((leg) => leg.symbol))
    const v59Fallback = extractXenonSystemOneDecisionAudit(
      built.doc.bindings.cycleId,
      built.doc.contentHash,
      built.target,
      built.doc.dispatchable,
      built.doc.targetPlan.status,
      undefined,
    )
    const skippedWithContext = extractXenonSkippedEntries(
      built.doc.contentHash,
      built.target,
      built.doc.targetPlan.status,
      built.doc.targetPlan.reason,
      plannedSymbols,
      'JEV_V59',
      v59Fallback,
    )
    const skippedWithoutContext = extractXenonSkippedEntries(
      built.doc.contentHash,
      built.target,
      built.doc.targetPlan.status,
      built.doc.targetPlan.reason,
      plannedSymbols,
      'JEV_V59',
      null,
    )
    return { v59Fallback, skippedWithContext, skippedWithoutContext }
  }

  return {
    date,
    minuteIso,
    makeFill,
    makeOrder,
    makeRow,
    runFallback,
    runReport,
    resolveBaynFeatureFlagsOverride,
    evaluateXenonPlanWithFullBasket,
  }
}

test('replays planner flags and session history (closed trips & fills) for suppressed v59 entries', async () => {
  const h = await makeAuditRollingScenarioHelper()
  const baseP2 = await h.makeRow({ minute: 90, seedHex: '1', atr10RangeBpsBySymbol: { QQQ: 80 }, lookbackDeltaBps: 50 })
  const baseSymbols = baseP2.basePlanOrders.map((c) => c.order.symbol)
  expect(baseSymbols.length).toBeGreaterThanOrEqual(2)
  const [s1, s2] = [baseSymbols[0]!, baseSymbols[1]!]

  const suppressedCases = [
    {
      name: 'retire rolling entries at minute 90',
      options: {
        minute: 90,
        seedHex: '2',
        featureFlags: h.resolveBaynFeatureFlagsOverride({ xenonRetireRollingEntries: true }),
      },
      expectSessionFills: false,
      expectRoundTrips: false,
    },
    {
      name: 'strong rolling gate after minute 240',
      options: {
        minute: 255,
        seedHex: '3',
        atr10RangeBpsBySymbol: { QQQ: 80 },
        lookbackDeltaBps: 50,
        featureFlags: h.resolveBaynFeatureFlagsOverride({ xenonStrongRollingGate: true }),
      },
      expectSessionFills: false,
      expectRoundTrips: false,
    },
    {
      name: 'strong rolling gate weak signal at minute 90',
      options: {
        minute: 90,
        seedHex: '4',
        atr10RangeBpsBySymbol: { QQQ: 80 },
        lookbackDeltaBps: 10,
        featureFlags: h.resolveBaynFeatureFlagsOverride({ xenonStrongRollingGate: true }),
      },
      expectSessionFills: false,
      expectRoundTrips: false,
    },
    {
      name: 'strong rolling gate exhausted by prior P2 fill with late order.observedAt',
      options: {
        minute: 90,
        seedHex: '5',
        atr10RangeBpsBySymbol: { QQQ: 80 },
        lookbackDeltaBps: 50,
        featureFlags: h.resolveBaynFeatureFlagsOverride({ xenonStrongRollingGate: true }),
        extraOrders: (accountId: string) => [
          h.makeOrder({
            brokerOrderId: 'prior-p2-order',
            accountId,
            symbol: s1,
            side: OrderSide.Buy,
            observedAt: h.minuteIso(91, 500),
          }),
        ],
        sessionFills: (accountId: string) => [
          h.makeFill({
            fillId: 'prior-p2-fill',
            brokerOrderId: 'prior-p2-order',
            accountId,
            symbol: s1,
            side: OrderSide.Buy,
            occurredAt: h.minuteIso(46),
          }),
        ],
      },
      expectSessionFills: true,
      expectRoundTrips: false,
    },
    {
      name: 'session reentry gate closed round trips suppressing all candidates',
      options: {
        minute: 90,
        seedHex: '6',
        featureFlags: h.resolveBaynFeatureFlagsOverride({ xenonSessionReentryGate: true }),
        sessionClosedRoundTrips: baseSymbols.map((symbol) => ({
          symbol,
          side: 'LONG' as const,
          netPnlMicros: '-1000000',
          closedAt: h.minuteIso(40),
        })),
      },
      expectSessionFills: false,
      expectRoundTrips: true,
    },
  ] as const

  for (const scenario of suppressedCases) {
    const built = await h.makeRow(scenario.options)
    expect(built.target.selectedSymbols).toEqual([])
    expect(built.target.sessionFills !== undefined).toBe(scenario.expectSessionFills)
    expect(built.target.sessionClosedRoundTrips !== undefined).toBe(scenario.expectRoundTrips)

    const proj = projectAuditDecisionRow(built.row, built.account, h.date)
    expect(proj.verified).toBe(true)
    expect(proj.entries).toEqual([])
    expect(proj.jevEvaluations).toEqual([])
    expect(proj.skippedEntries).toEqual([])

    const fallback = h.runFallback(built)
    expect(fallback.v59Fallback).not.toBeNull()
    expect(fallback.v59Fallback!.jevEvaluations).toEqual([])
    expect(fallback.skippedWithContext).toEqual([])
    expect(fallback.skippedWithoutContext).toEqual([])
  }

  // Partial suppression: closed round trips variant blocks s1 while keeping s2 audited.
  const partialTrip = await h.makeRow({
    minute: 90,
    seedHex: '7',
    featureFlags: h.resolveBaynFeatureFlagsOverride({ xenonSessionReentryGate: true }),
    sessionClosedRoundTrips: [{ symbol: s1, side: 'LONG', netPnlMicros: '-1000000', closedAt: h.minuteIso(40) }],
    vetoSymbols: [s2],
  })
  expect(partialTrip.target.sessionClosedRoundTrips).toBeDefined()
  expect(partialTrip.target.sessionFills).toBeUndefined()
  const partialTripProj = projectAuditDecisionRow(partialTrip.row, partialTrip.account, h.date)
  expect(partialTripProj.verified).toBe(true)
  expect(partialTripProj.jevEvaluations.some((e) => e.symbol === s1)).toBe(false)
  expect(partialTripProj.skippedEntries.some((e) => e.symbol === s1)).toBe(false)
  expect(partialTripProj.jevEvaluations.some((e) => e.symbol === s2)).toBe(true)
  expect(partialTripProj.skippedEntries.find((e) => e.symbol === s2)).toMatchObject({
    reason: EntrySkipReason.JevVeto,
  })
  const partialTripFallback = h.runFallback(partialTrip)
  expect(partialTripFallback.v59Fallback?.jevEvaluations).toEqual(partialTripProj.jevEvaluations)
  expect(partialTripFallback.skippedWithContext).toEqual([...partialTripProj.skippedEntries])
  expect(partialTripFallback.skippedWithoutContext.some((e) => e.symbol === s1)).toBe(false)

  // Partial suppression: session fills variant (losing opening F1 round trip at minutes 2 and 10).
  // Opening fills (< 45) leave completedP2Baskets === 0 so strong gate admits while reentry gate suppresses s1.
  const partialFills = await h.makeRow({
    minute: 90,
    seedHex: '8',
    atr10RangeBpsBySymbol: { QQQ: 80 },
    lookbackDeltaBps: 50,
    featureFlags: h.resolveBaynFeatureFlagsOverride({
      xenonStrongRollingGate: true,
      xenonSessionReentryGate: true,
    }),
    extraOrders: (accountId) => [
      h.makeOrder({
        brokerOrderId: 'f1-open',
        accountId,
        symbol: s1,
        side: OrderSide.Buy,
        observedAt: h.minuteIso(91, 500),
      }),
      h.makeOrder({
        brokerOrderId: 'f1-close',
        accountId,
        symbol: s1,
        side: OrderSide.Sell,
        observedAt: h.minuteIso(91, 500),
      }),
    ],
    sessionFills: (accountId) => [
      h.makeFill({
        fillId: 'f1-open-fill',
        brokerOrderId: 'f1-open',
        accountId,
        symbol: s1,
        side: OrderSide.Buy,
        priceAtoms: '100000000000',
        occurredAt: h.minuteIso(2),
      }),
      h.makeFill({
        fillId: 'f1-close-fill',
        brokerOrderId: 'f1-close',
        accountId,
        symbol: s1,
        side: OrderSide.Sell,
        priceAtoms: '99000000000',
        occurredAt: h.minuteIso(10),
      }),
    ],
    vetoSymbols: [s2],
  })
  expect(partialFills.target.sessionFills).toBeDefined()
  expect(partialFills.target.sessionClosedRoundTrips).toBeUndefined()
  const partialFillsProj = projectAuditDecisionRow(partialFills.row, partialFills.account, h.date)
  expect(partialFillsProj.verified).toBe(true)
  expect(partialFillsProj.jevEvaluations.some((e) => e.symbol === s1)).toBe(false)
  expect(partialFillsProj.skippedEntries.some((e) => e.symbol === s1)).toBe(false)
  expect(partialFillsProj.jevEvaluations.some((e) => e.symbol === s2)).toBe(true)
  expect(partialFillsProj.skippedEntries.find((e) => e.symbol === s2)).toMatchObject({
    reason: EntrySkipReason.JevVeto,
  })
  const partialFillsFallback = h.runFallback(partialFills)
  expect(partialFillsFallback.v59Fallback?.jevEvaluations).toEqual(partialFillsProj.jevEvaluations)
  expect(partialFillsFallback.skippedWithContext).toEqual([...partialFillsProj.skippedEntries])
  expect(partialFillsFallback.skippedWithoutContext.some((e) => e.symbol === s1)).toBe(false)
}, 45_000)

test('preserves baseline, enforces protocol/phase restrictions, attributes P2 single-leg, fences 3x sizing to V60, and fails closed on history tampering', async () => {
  const h = await makeAuditRollingScenarioHelper()

  // 1) Unchanged baseline (no flags) at rolling P2 minute 90.
  const baseP2 = await h.makeRow({ minute: 90, seedHex: '1', atr10RangeBpsBySymbol: { QQQ: 80 }, lookbackDeltaBps: 50 })
  const baseSymbols = baseP2.basePlanOrders.map((c) => c.order.symbol)
  const [s1, s2] = [baseSymbols[0]!, baseSymbols[1]!]
  const baseP2Proj = projectAuditDecisionRow(baseP2.row, baseP2.account, h.date)
  expect(baseP2Proj.verified).toBe(true)
  expect(baseP2Proj.jevEvaluations.map((e) => e.symbol)).toEqual(baseSymbols)
  const baseP2Fallback = h.runFallback(baseP2)
  expect(baseP2Fallback.v59Fallback?.jevEvaluations).toEqual(baseP2Proj.jevEvaluations)
  expect(baseP2Fallback.skippedWithContext).toEqual([...baseP2Proj.skippedEntries])

  // 2) Restriction: xenonRetireRollingEntries does NOT suppress opening F1 minute 1.
  const f1Retire = await h.makeRow({
    minute: 1,
    seedHex: '2',
    featureFlags: h.resolveBaynFeatureFlagsOverride({ xenonRetireRollingEntries: true }),
  })
  const f1RetireProj = projectAuditDecisionRow(f1Retire.row, f1Retire.account, h.date)
  expect(f1RetireProj.verified).toBe(true)
  expect(f1RetireProj.jevEvaluations.length).toBeGreaterThanOrEqual(2)
  expect(f1RetireProj.jevEvaluations.every((e) => e.xenonTag.startsWith('F1_'))).toBe(true)
  const f1RetireFallback = h.runFallback(f1Retire)
  expect(f1RetireFallback.v59Fallback?.jevEvaluations).toEqual(f1RetireProj.jevEvaluations)
  expect(f1RetireFallback.skippedWithContext).toEqual([...f1RetireProj.skippedEntries])

  // 3) Restriction: strong rolling gate with only an opening F1 fill (< minute 45) still admits rolling P2.
  const strongWithOpeningFill = await h.makeRow({
    minute: 90,
    seedHex: '3',
    atr10RangeBpsBySymbol: { QQQ: 80 },
    lookbackDeltaBps: 50,
    featureFlags: h.resolveBaynFeatureFlagsOverride({ xenonStrongRollingGate: true }),
    extraOrders: (accountId) => [
      h.makeOrder({
        brokerOrderId: 'open-only-order',
        accountId,
        symbol: s1,
        side: OrderSide.Buy,
        observedAt: h.minuteIso(91, 500),
      }),
    ],
    sessionFills: (accountId) => [
      h.makeFill({
        fillId: 'open-only-fill',
        brokerOrderId: 'open-only-order',
        accountId,
        symbol: s1,
        side: OrderSide.Buy,
        occurredAt: h.minuteIso(2),
      }),
    ],
  })
  const strongWithOpeningFillProj = projectAuditDecisionRow(
    strongWithOpeningFill.row,
    strongWithOpeningFill.account,
    h.date,
  )
  expect(strongWithOpeningFillProj.verified).toBe(true)
  expect(strongWithOpeningFillProj.jevEvaluations.map((e) => e.symbol)).toEqual(baseSymbols)

  // 4) P2 single-leg concentration: drops second leg with VETO_UNHEDGED_P2_CONCENTRATION and BasketUnpaired skip.
  const singleLegP2 = await h.makeRow({
    minute: 90,
    seedHex: '4',
    featureFlags: h.resolveBaynFeatureFlagsOverride({ xenonP2SingleLegPerWindow: true }),
  })
  const singleLegProj = projectAuditDecisionRow(singleLegP2.row, singleLegP2.account, h.date)
  expect(singleLegProj.verified).toBe(true)
  expect(singleLegP2.target.selectedSymbols).toEqual([s1])
  expect(singleLegProj.jevEvaluations.find((e) => e.symbol === s1)?.basketDroppedReason).toBeNull()
  expect(singleLegProj.jevEvaluations.find((e) => e.symbol === s2)?.basketDroppedReason).toBe(
    'VETO_UNHEDGED_P2_CONCENTRATION',
  )
  expect(singleLegProj.skippedEntries.find((e) => e.symbol === s2)).toMatchObject({
    reason: EntrySkipReason.BasketUnpaired,
    detail: 'VETO_UNHEDGED_P2_CONCENTRATION',
  })
  const singleLegReport = await h.runReport(singleLegP2.account, [singleLegP2.row])
  const droppedCount = baseSymbols.length - 1
  expect(singleLegReport.report.xenonAttribution?.jevFilter).toMatchObject({
    basketDropped: droppedCount,
    basketDroppedByReason: { VETO_UNHEDGED_P2_CONCENTRATION: droppedCount },
  })

  // Opening F1 window is unaffected by xenonP2SingleLegPerWindow.
  const singleLegF1 = await h.makeRow({
    minute: 1,
    seedHex: '5',
    featureFlags: h.resolveBaynFeatureFlagsOverride({ xenonP2SingleLegPerWindow: true }),
  })
  const singleLegF1Proj = projectAuditDecisionRow(singleLegF1.row, singleLegF1.account, h.date)
  expect(singleLegF1Proj.verified).toBe(true)
  expect(singleLegF1Proj.jevEvaluations.every((e) => e.basketDroppedReason === null)).toBe(true)

  // 5) A V59 document stays at baseline even with the flag set. Only the bound V60 policy may triple.
  const vetoBase = await h.makeRow({ minute: 90, seedHex: '6', vetoSymbols: baseSymbols })
  const tripleFlags = h.resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true })
  const vetoTriple = await h.makeRow({ minute: 90, seedHex: '7', vetoSymbols: baseSymbols, featureFlags: tripleFlags })
  const vetoBaseProj = projectAuditDecisionRow(vetoBase.row, vetoBase.account, h.date)
  const vetoTripleProj = projectAuditDecisionRow(vetoTriple.row, vetoTriple.account, h.date)
  const baseSkip = vetoBaseProj.skippedEntries.find((e) => e.symbol === s1)!
  const tripleSkip = vetoTripleProj.skippedEntries.find((e) => e.symbol === s1)!
  const triplePlannerOrder = Result.getOrThrow(
    h.evaluateXenonPlanWithFullBasket(vetoTriple.owned.verified, { graceMinutes: 2, featureFlags: tripleFlags }),
  ).fullOriginatingOrders.find(
    (order): order is import('@/src/strategy/xenon-intraday-core/signals').XenonPlannedEnterOrder =>
      order.action === 'ENTER' && order.symbol === s1,
  )!
  expect(baseSkip.plannedNotionalMicros).toBeDefined()
  expect(tripleSkip.plannedNotionalMicros).toBe(triplePlannerOrder.notionalMicros.toString())
  expect(baseSkip.plannedNotionalMicros).toBe('36000000000')
  expect(tripleSkip.plannedNotionalMicros).toBe(baseSkip.plannedNotionalMicros)
  const vetoTripleFallback = h.runFallback(vetoTriple)
  expect(vetoTripleFallback.skippedWithContext).toEqual([...vetoTripleProj.skippedEntries])
  expect(vetoTripleFallback.skippedWithoutContext.find((e) => e.symbol === s1)?.plannedNotionalMicros).toBe(
    triplePlannerOrder.notionalMicros.toString(),
  )

  // 5b) Restriction: non-v59 (v58) skips ignore xenonRetireRollingEntries and xenonTripleRisk.
  const v58Base = await h.makeRow({
    protocolDocument: candidateJevProtocolV58Document,
    minute: 180,
    seedHex: '9',
  })
  const v58Flags = h.resolveBaynFeatureFlagsOverride({ xenonRetireRollingEntries: true, xenonTripleRisk: true })
  const v58WithFlags = await h.makeRow({
    protocolDocument: candidateJevProtocolV58Document,
    minute: 180,
    seedHex: 'a',
    featureFlags: v58Flags,
  })
  const v58BaseSkips = extractXenonSkippedEntries(
    v58Base.doc.contentHash,
    v58Base.target,
    'NO_TRADE',
    null,
    new Set(),
    'JEV_V58',
    null,
  )
  const v58FlagSkips = extractXenonSkippedEntries(
    v58WithFlags.doc.contentHash,
    v58WithFlags.target,
    'NO_TRADE',
    null,
    new Set(),
    'JEV_V58',
    null,
  )
  expect(
    v58FlagSkips.map(({ symbol, reason, plannedNotionalMicros }) => ({ symbol, reason, plannedNotionalMicros })),
  ).toEqual(
    v58BaseSkips.map(({ symbol, reason, plannedNotionalMicros }) => ({ symbol, reason, plannedNotionalMicros })),
  )

  // 6) Tampering with persisted sessionFills or sessionClosedRoundTrips fails closed.
  const tamperedFills = {
    ...strongWithOpeningFill.row,
    document_json: JSON.stringify({
      ...strongWithOpeningFill.doc,
      strategyDecision: {
        ...strongWithOpeningFill.doc.strategyDecision,
        sessionFills: [],
      },
    }),
  }
  const missingTripsDoc = structuredClone(
    (
      await h.makeRow({
        minute: 90,
        seedHex: '8',
        featureFlags: h.resolveBaynFeatureFlagsOverride({ xenonSessionReentryGate: true }),
        sessionClosedRoundTrips: [{ symbol: s1, side: 'LONG', netPnlMicros: '-1000000', closedAt: h.minuteIso(40) }],
      })
    ).doc,
  )
  const sd = missingTripsDoc.strategyDecision as Record<string, unknown>
  delete sd['sessionClosedRoundTrips']
  const tamperedTrips = {
    ...baseP2.row,
    key: missingTripsDoc.bindings.cycleId,
    cycle_id: missingTripsDoc.bindings.cycleId,
    decision_hash: missingTripsDoc.contentHash,
    created_at: new Date(missingTripsDoc.createdAt),
    document_json: JSON.stringify(missingTripsDoc),
  }
  for (const badRow of [tamperedFills, tamperedTrips]) {
    expect(projectAuditDecisionRow(badRow, baseP2.account, h.date)).toMatchObject({
      verified: false,
      entries: [],
      jevEvaluations: [],
      skippedEntries: [],
    })
  }
}, 45_000)
