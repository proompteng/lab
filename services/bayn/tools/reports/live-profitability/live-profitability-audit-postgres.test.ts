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
      const levels = target.exitPolicy.plans[leg.symbol]!.levels
      expect(clocks.get(date)?.v53ExitPlans.get(document.orderedIntentIds[0]!)).toEqual(
        sleeve === 'JEV_V53'
          ? {
              decisionHash: document.contentHash,
              symbol: leg.symbol,
              stopPriceMicros: levels.stopPriceMicros,
              profitLimitPriceMicros: levels.profitLimitPriceMicros,
            }
          : undefined,
      )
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
  const { v59P2SingleLegSelectionPolicyHash } = await import('@/src/jev/v59-xenon-jev-questions')
  expect(
    s.jevEvaluations?.some(
      (e) =>
        e.usable &&
        !e.activeAdmitted &&
        e.activeReason === 'RED_FLAG_VETO' &&
        e.basketDroppedReason === null &&
        e.p2SingleLegShadowPolicyHash === v59P2SingleLegSelectionPolicyHash &&
        e.p2SingleLegShadowRevisitedFilledWindow === false,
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

test('replays sequential JEV_V59 decisions through live-profitability audit and blocks stacking when revisiting a filled P2_MID window', async () => {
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
  const { v59P2SingleLegSelectionPolicyHash } = await import('@/src/jev/v59-xenon-jev-questions')
  const { originatingXenonDecisionMinute } = await import('@/src/jev/xenon-signals')
  const { matchedCommittedDecisionFixture } = await import('@/src/intraday-replay/matched-entry.test-support')
  const { renderAuditMarkdown } = await import('@/tools/reports/live-profitability/render')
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
  expect(entry1).toMatchObject({
    symbol: leg1,
    p2SingleLegShadowSelected: true,
    p2SingleLegShadowRevisitedFilledWindow: false,
    p2SingleLegShadowPolicyHash: v59P2SingleLegSelectionPolicyHash,
  })
  expect(entry2).toMatchObject({
    symbol: leg2,
    p2SingleLegShadowSelected: false,
    p2SingleLegShadowRevisitedFilledWindow: true,
    p2SingleLegShadowPolicyHash: v59P2SingleLegSelectionPolicyHash,
  })
  expect(
    s.jevEvaluations?.some(
      (e) =>
        e.decisionHash === second.committed.contentHash &&
        e.symbol === leg2 &&
        e.p2SingleLegShadowSelected === false &&
        e.p2SingleLegShadowPolicyHash === v59P2SingleLegSelectionPolicyHash &&
        e.p2SingleLegShadowRevisitedFilledWindow === true,
    ),
  ).toBe(true)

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
  expect(decodedReceipt.sessions[0]!.xenonAttribution?.p2SingleLegShadow).toEqual({
    basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY',
    policyHash: v59P2SingleLegSelectionPolicyHash,
    evaluatedEntries: 2,
    unevaluatedV59Entries: 0,
    retainedEntries: 1,
    droppedEntries: 1,
    revisitedFilledWindowDroppedEntries: 1,
    revisitedFilledWindowEvaluations: expect.any(Number),
    droppedFilledEntries: 1,
    unattributedDroppedFilledEntries: 0,
    droppedSymbols: [leg2],
    actualGrossRealizedMicros: '80000000',
    droppedActualGrossRealizedMicros: '-120000000',
    matchedCounterfactualGrossRealizedMicros: '200000000',
    matchedCounterfactualGrossDeltaMicros: '120000000',
    matchedCounterfactualDirectFeesSavedMicros: '500000',
  })
  expect(
    decodedReceipt.sessions[0]!.xenonAttribution!.p2SingleLegShadow!.revisitedFilledWindowEvaluations,
  ).toBeGreaterThanOrEqual(1)
  const md = renderAuditMarkdown(report)
  expect(md).toContain('P2 single-leg shadow')
  expect(md).toContain('ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY')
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

test('evaluates compareJevEntryWithEvidenceShadow on retained JEV_V59 P2 grace-window reversal and admitted entries', async () => {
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
  const { v59EvidenceDriftP2ReversalShadowCandidate } = await import('@/src/jev/entry-invalidation')
  const { makeIntradayMomentumTestSnapshot } = await import('@/src/strategy/intraday-momentum/test-support')
  const { streamingFixtureFromRaw, streamingFixtureRequest } = await import('@/src/testing/streaming-market-fixture')
  const { canonicalHashV1Result } = await import('@/src/hash')
  const { decideJevEntry } = await import('@/src/jev/decision')
  const { originatingXenonDecisionMinute } = await import('@/src/jev/xenon-signals')
  const { matchedCommittedDecisionFixture } = await import('@/src/intraday-replay/matched-entry.test-support')
  const { renderAuditMarkdown } = await import('@/tools/reports/live-profitability/render')
  const { AuditReceipt } = await import('@/tools/reports/scorecard/multi-horizon-scorecard-receipts')
  const { strictParseOptions } = await import('@/src/schemas')
  const { regularEquitySessions } = await import('@/src/market-hours')
  const { OrderType } = await import('@/src/execution/contracts')
  const { jevPricingQuery } = await import('@/src/jev/runtime')
  const { evaluateRetainedEntryEvidenceDriftShadow } =
    await import('@/tools/reports/live-profitability/live-profitability-audit-postgres')

  const { calendar, sessionDate: date } = streamingFixtureRequest()
  const openMs = Date.parse(regularEquitySessions(calendar).find((entry) => entry.date === date)!.openAt)
  const buildDecision = async (
    minute: number,
    cycleBindingId: string,
    obsBid: number,
    obsAsk: number,
    pricingBid: number,
    pricingAsk: number,
    filledSymbol?: string,
  ) => {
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
        quotes: raw.quotes.map((quote) => ({ ...quote, bidPrice: obsBid, askPrice: obsAsk })),
        trades: [
          ...raw.trades.map((trade) => ({
            ...trade,
            price: (obsBid + obsAsk) / 2,
            eventAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
            ingestedAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
          })),
          ...raw.trades.map((trade) => ({
            ...trade,
            price: (obsBid + obsAsk) / 2,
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
    const pricingAt = decidedAt
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, target.selectedSymbols),
    )
    const pricing = streamingFixtureFromRaw(
      {
        ...raw,
        quotes: raw.quotes.map((quote) =>
          target.selectedSymbols.includes(quote.symbol)
            ? {
                ...quote,
                bidPrice: pricingBid,
                askPrice: pricingAsk,
                eventAt: new Date(Date.parse(decidedAt) - 20).toISOString(),
                ingestedAt: new Date(Date.parse(decidedAt) - 10).toISOString(),
              }
            : quote,
        ),
        trades: raw.trades.map((trade) =>
          target.selectedSymbols.includes(trade.symbol)
            ? {
                ...trade,
                price: (pricingBid + pricingAsk) / 2,
                eventAt: new Date(Date.parse(decidedAt) - 20).toISOString(),
                ingestedAt: new Date(Date.parse(decidedAt) - 10).toISOString(),
              }
            : trade,
        ),
      },
      pricingQuery,
    ).snapshot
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

  // First decision: grace minute m=46 (originating minute 45) with 0bp obs->pricing drift
  // and both quotes at 100.06/100.08 (mid 100.07 is -13bp below originating bar close 100.20) -> SIGNAL_BAR_REVERSAL
  const reversed = await buildDecision(46, '1'.repeat(64), 100.06, 100.08, 100.06, 100.08)
  expect(reversed.target.selectedSymbols).toHaveLength(1)
  const revSym = reversed.target.selectedSymbols[0]!
  const revIntentId = reversed.committed.orderedIntentIds[0]!
  const revQty = reversed.committed.targetPlan.intentTargets[0]!.quantityAtoms
  const revSide = reversed.committed.targetPlan.intentTargets[0]!.side

  // Fail-closed check: missing executionMarketDataRows on dedicated-pricing document yields undefined
  const { executionMarketDataRows: _unused, ...stripped } = reversed.committed
  expect(evaluateRetainedEntryEvidenceDriftShadow(stripped)).toBeUndefined()

  // Second decision: admitted entry with obs & pricing mid matching bar close (100.19/100.21)
  const admitted = await buildDecision(46, '2'.repeat(64), 100.19, 100.21, 100.19, 100.21, revSym)
  expect(admitted.target.selectedSymbols).toHaveLength(1)
  const admSym = admitted.target.selectedSymbols[0]!
  const admIntentId = admitted.committed.orderedIntentIds[0]!
  const admQty = admitted.committed.targetPlan.intentTargets[0]!.quantityAtoms
  const admSide = admitted.committed.targetPlan.intentTargets[0]!.side

  const refs = [reversed.committed, admitted.committed].map((doc) => ({
    source: 'entry' as const,
    key: doc.bindings.cycleId,
    cycle_id: doc.bindings.cycleId,
    decision_hash: doc.contentHash,
    created_at: new Date(doc.createdAt),
  }))
  const docs = [reversed.committed, admitted.committed].map((doc, idx) => ({
    ...refs[idx]!,
    document_json: JSON.stringify(doc),
  }))
  const t1In = new Date(openMs + 47 * 60_000 + 5_000).toISOString()
  const t1Out = new Date(openMs + 90 * 60_000).toISOString()
  const t2In = new Date(openMs + 47 * 60_000 + 10_000).toISOString()
  const t2Out = new Date(openMs + 95 * 60_000).toISOString()
  const oppositeSide = (s: OrderSide) => (s === OrderSide.Buy ? OrderSide.Sell : OrderSide.Buy)
  const orders = [
    {
      id: 'ord-rev-in',
      entryId: null,
      intentId: revIntentId,
      parentId: null,
      strategyDecisionHash: reversed.committed.bindings.strategyDecisionHash,
      protectionEntryHash: null,
      intentCreatedAt: null,
      canceledObservedAt: null,
      symbol: revSym,
      side: revSide,
      type: OrderType.Limit,
      status: OrderStatus.Filled,
      quantityAtoms: revQty,
      limitMicros: '100200000',
      stopMicros: null,
      exitReferenceMicros: null,
      openedAt: t1In,
      terminalAt: t1In,
      protective: false,
    },
    {
      id: 'ord-rev-out',
      entryId: null,
      intentId: null,
      parentId: 'ord-rev-in',
      strategyDecisionHash: null,
      protectionEntryHash: null,
      intentCreatedAt: null,
      canceledObservedAt: null,
      symbol: revSym,
      side: oppositeSide(revSide),
      type: OrderType.Limit,
      status: OrderStatus.Filled,
      quantityAtoms: revQty,
      limitMicros: '99000000',
      stopMicros: null,
      exitReferenceMicros: null,
      openedAt: t1Out,
      terminalAt: t1Out,
      protective: false,
    },
    {
      id: 'ord-adm-in',
      entryId: null,
      intentId: admIntentId,
      parentId: null,
      strategyDecisionHash: admitted.committed.bindings.strategyDecisionHash,
      protectionEntryHash: null,
      intentCreatedAt: null,
      canceledObservedAt: null,
      symbol: admSym,
      side: admSide,
      type: OrderType.Limit,
      status: OrderStatus.Filled,
      quantityAtoms: admQty,
      limitMicros: '100300000',
      stopMicros: null,
      exitReferenceMicros: null,
      openedAt: t2In,
      terminalAt: t2In,
      protective: false,
    },
    {
      id: 'ord-adm-out',
      entryId: null,
      intentId: null,
      parentId: 'ord-adm-in',
      strategyDecisionHash: null,
      protectionEntryHash: null,
      intentCreatedAt: null,
      canceledObservedAt: null,
      symbol: admSym,
      side: oppositeSide(admSide),
      type: OrderType.Limit,
      status: OrderStatus.Filled,
      quantityAtoms: admQty,
      limitMicros: '101500000',
      stopMicros: null,
      exitReferenceMicros: null,
      openedAt: t2Out,
      terminalAt: t2Out,
      protective: false,
    },
  ]
  const fills = [
    {
      id: 'fill-rev-in',
      orderId: 'ord-rev-in',
      symbol: revSym,
      side: revSide,
      at: t1In,
      observedAt: t1In,
      availableAt: t1In,
      quantityAtoms: revQty,
      priceAtoms: '100070000000',
      feeMicros: '100000',
      realizedMicros: '0',
    },
    {
      id: 'fill-rev-out',
      orderId: 'ord-rev-out',
      symbol: revSym,
      side: oppositeSide(revSide),
      at: t1Out,
      observedAt: t1Out,
      availableAt: t1Out,
      quantityAtoms: revQty,
      priceAtoms: '99000000000',
      feeMicros: '150000',
      realizedMicros: '-200000000',
    },
    {
      id: 'fill-adm-in',
      orderId: 'ord-adm-in',
      symbol: admSym,
      side: admSide,
      at: t2In,
      observedAt: t2In,
      availableAt: t2In,
      quantityAtoms: admQty,
      priceAtoms: '100200000000',
      feeMicros: '100000',
      realizedMicros: '0',
    },
    {
      id: 'fill-adm-out',
      orderId: 'ord-adm-out',
      symbol: admSym,
      side: oppositeSide(admSide),
      at: t2Out,
      observedAt: t2Out,
      availableAt: t2Out,
      quantityAtoms: admQty,
      priceAtoms: '101500000000',
      feeMicros: '100000',
      realizedMicros: '150000000',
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

  const { input, clocks } = await Effect.runPromise(
    readTimedProfitability(sql, reversed.account, [date], BrokerEnvironment.Sandbox),
  )
  const decoded = Result.getOrThrow(decodeAuditInput(input))
  const s = decoded.sessions[0]!
  const revEntry = s.entries.find((e) => e.id === revIntentId)!
  const admEntry = s.entries.find((e) => e.id === admIntentId)!
  const bindings = clocks.get(date)!.entryBindings
  for (const entry of [revEntry, admEntry]) {
    const bound = s.jevEvaluations!.filter((e) => bindings.get(JSON.stringify([e.decisionHash, e.symbol])) === entry.id)
    expect(bound).toHaveLength(1)
    expect(bound[0]).toMatchObject({
      symbol: entry.symbol,
      side: entry.side,
      xenonTag: entry.xenonTag,
      decidedAt: entry.decidedAt,
      decisionStatus: 'PLANNED',
      usable: true,
      activeAdmitted: true,
      activeReason: null,
      basketDroppedReason: null,
      requestHash: expect.any(String),
    })
  }
  expect(revEntry.evidenceDriftShadow?.comparisonHash).toMatch(/^[0-9a-f]{64}$/)
  expect(revEntry.evidenceDriftShadow).toMatchObject({
    candidateId: v59EvidenceDriftP2ReversalShadowCandidate.candidateId,
    policyHash: v59EvidenceDriftP2ReversalShadowCandidate.policyHash,
    admitted: false,
    rejectionKind: 'SIGNAL_BAR_REVERSAL',
    rejectedSymbol: revSym,
    observationAnchorKind: 'tight-quote-midpoint',
    pricingAnchorKind: 'tight-quote-midpoint',
    originatingSignalMinute: 45,
  })
  expect(admEntry.evidenceDriftShadow?.comparisonHash).toMatch(/^[0-9a-f]{64}$/)
  expect(admEntry.evidenceDriftShadow).toMatchObject({
    candidateId: v59EvidenceDriftP2ReversalShadowCandidate.candidateId,
    policyHash: v59EvidenceDriftP2ReversalShadowCandidate.policyHash,
    admitted: true,
    rejectionKind: null,
    rejectedSymbol: null,
    observationAnchorKind: 'tight-quote-midpoint',
    pricingAnchorKind: 'tight-quote-midpoint',
    originatingSignalMinute: 45,
  })

  const report = analyzeProfitability(decoded)
  const receipt = Result.getOrThrow(Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)(report))
  expect(receipt.sessions[0]!.evidenceDriftShadow).toEqual({
    basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY',
    candidateId: v59EvidenceDriftP2ReversalShadowCandidate.candidateId,
    policyHash: v59EvidenceDriftP2ReversalShadowCandidate.policyHash,
    eligibleEntries: 2,
    evaluatedEntries: 2,
    unevaluatedEligibleEntries: 0,
    matchRate: 1,
    admittedEntries: 1,
    rejectedEntries: 1,
    rejectedByKind: { SIGNAL_BAR_REVERSAL: 1 },
    rejectedFilledEntries: 1,
    rejectedUnfilledEntries: 0,
    admittedUnfilledEntries: 0,
    unattributedRejectedFilledEntries: 0,
    missingAnchorEntries: 0,
    rejectedSymbols: [revSym],
    actualGrossRealizedMicros: '-50000000',
    rejectedActualGrossRealizedMicros: '-200000000',
    matchedCounterfactualGrossRealizedMicros: '150000000',
    matchedCounterfactualGrossDeltaMicros: '200000000',
    matchedCounterfactualDirectFeesSavedMicros: '250000',
    unallocatedSessionPostedFeesMicros: '0',
  })
  expect(renderAuditMarkdown(report)).toContain('SIGNAL_BAR_REVERSAL=1')
})

test('evaluates compositeReversalDriftShadowCandidate on retained non-Xenon JEV_V50 entry without xenonAttribution', async () => {
  const { defaultJevProtocolDocument } = await import('@/src/jev/protocol')
  const { compositeReversalDriftShadowCandidate } = await import('@/src/jev/entry-invalidation')
  const { decideJevEntry } = await import('@/src/jev/decision')
  const { nativeJevBatchResult, nativeJevDecisionEvidence, nativeJevFixture } =
    await import('@/src/jev/native.test-support')
  const { jevPricingQuery } = await import('@/src/jev/runtime')
  const { streamingFixtureFromRaw } = await import('@/src/testing/streaming-market-fixture')
  const { matchedCommittedTargetFixture } = await import('@/src/intraday-replay/matched-entry.test-support')
  const { evaluateRetainedEntryEvidenceDriftShadow } =
    await import('@/tools/reports/live-profitability/live-profitability-audit-postgres')
  const { AuditReceipt } = await import('@/tools/reports/scorecard/multi-horizon-scorecard-receipts')
  const { strictParseOptions } = await import('@/src/schemas')

  const fixture = nativeJevFixture(undefined, undefined, undefined, defaultJevProtocolDocument)
  const retained = nativeJevDecisionEvidence(fixture)
  const decision = Result.getOrThrow(
    decideJevEntry({
      ...retained,
      batchResult: nativeJevBatchResult(retained.batchPlan, retained.decidedAt),
    }),
  )
  const targetSymbol = decision.selectedSymbols[0]!
  const pricingAt = decision.decidedAt
  const query = Result.getOrThrow(
    jevPricingQuery(
      fixture.draft,
      fixture.protocol,
      fixture.snapshot.manifest.calendar,
      pricingAt,
      decision.selectedSymbols,
    ),
  )
  const origQuote = fixture.snapshot.latestQuotes[targetSymbol]!
  const dropBid = Number((origQuote.bidPrice * 0.9987).toFixed(2))
  const dropAsk = Number((origQuote.askPrice * 0.9987).toFixed(2))
  const { snapshot: pricing } = streamingFixtureFromRaw(
    {
      ...fixture.snapshot,
      quotes: fixture.snapshot.quotes.map((quote) =>
        quote.symbol === targetSymbol ? { ...quote, bidPrice: dropBid, askPrice: dropAsk } : quote,
      ),
    },
    query,
  )
  const committed = await Effect.runPromise(
    matchedCommittedTargetFixture(fixture, decision, '100000000000', pricing, 6, 1),
  )
  expect(evaluateRetainedEntryEvidenceDriftShadow(committed)).toMatchObject({
    candidateId: compositeReversalDriftShadowCandidate.candidateId,
    candidatePolicyHash: compositeReversalDriftShadowCandidate.policyHash,
    shadowOutcome: 'REJECTED',
    shadowRejectionKind: 'POST_OBSERVATION_REVERSAL',
    shadowRejectedSymbol: targetSymbol,
  })

  const date = fixture.snapshot.manifest.sessionDate
  const account = fixture.portfolio.brokerState.account.accountId
  const ref = {
    source: 'entry' as const,
    key: committed.bindings.cycleId,
    cycle_id: committed.bindings.cycleId,
    decision_hash: committed.contentHash,
    created_at: new Date(committed.createdAt),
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
        if (q.includes('AS document_json'))
          return Effect.succeed([{ ...ref, document_json: JSON.stringify(committed) }])
        if (q.includes('count(*)::integer AS count FROM broker_events')) return Effect.succeed([{ count: 0 }])
        return Effect.succeed([])
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )
  const { input } = await Effect.runPromise(readTimedProfitability(sql, account, [date], BrokerEnvironment.Sandbox))
  const decoded = Result.getOrThrow(decodeAuditInput(input))
  const report = analyzeProfitability(decoded)
  const receipt = Result.getOrThrow(Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)(report))
  expect(receipt.sessions[0]!.xenonAttribution).toBeUndefined()
  expect(receipt.sessions[0]!.evidenceDriftShadow).toMatchObject({
    candidateId: compositeReversalDriftShadowCandidate.candidateId,
    policyHash: compositeReversalDriftShadowCandidate.policyHash,
    eligibleEntries: 1,
    evaluatedEntries: 1,
    matchRate: 1,
    rejectedEntries: 1,
    rejectedByKind: { POST_OBSERVATION_REVERSAL: 1 },
    rejectedUnfilledEntries: 1,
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
