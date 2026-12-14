import { describe, expect, test } from 'bun:test'
import type { PgClient } from '@effect/sql-pg'

import { Cause, Effect, Logger, References, Result } from 'effect'

import { provideTestLayer } from '../effect-test-support'

import { AccountStatus, type Account, type ReadEvidence } from '../broker/alpaca/model'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import { freezeVerifiedBrokerObservation } from '../broker/alpaca/observed-snapshot'
import { ExecutionStoreError, type ReconciliationPersistence } from '../db/execution-store/contract'
import { readIntentBindings } from '../db/intent-bindings'
import type { BrokerSnapshot, ReconciliationWriteResult } from '../db/reconciliation'
import { canonicalHashV1Result } from '../hash'
import { ReconciliationStatus, type Valuation } from '../execution/contracts'
import { persistStableSnapshot } from './broker-persistence'
import { normalizeSnapshot, prepareNormalizedSnapshot } from './broker-normalization'
import type { StableBrokerSnapshot } from './broker-reconciler-model'

const accountId = '61e69015-8549-4bfd-b9c3-01e75843f47d'
const observedAt = '2026-07-30T10:08:00.000Z'
const reconciliationId = Result.getOrThrow(canonicalHashV1Result('reconciliation-log-redaction'))
const accountingHash = Result.getOrThrow(canonicalHashV1Result('accounting-state'))

const evidence = (identity: string): ReadEvidence => ({
  requestId: `request-${identity}`,
  status: 200,
  contentHash: Result.getOrThrow(canonicalHashV1Result(identity)),
  observedAt,
})

const account: Account = {
  cryptoStatus: null,
  cryptoFeeTier: null,
  cashReportingQuantumMicros: '1' as const,
  nonMarginableBuyingPowerMicros: null,

  id: accountId,
  status: AccountStatus.Active,
  currency: 'USD',
  cashMicros: '1000000000',
  equityMicros: '1000000000',
  lastEquityMicros: '1000000000',
  buyingPowerMicros: '2000000000',
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  observedAt,
}

const snapshot: StableBrokerSnapshot = {
  account: { value: account, evidence: evidence('account') },
  positions: { value: [], evidence: evidence('positions') },
  history: {
    orders: { rows: [], observedAt },
    fills: [],
    fees: [],
  },
}

const valuation: Valuation = {
  schemaVersion: 'bayn.paper-valuation.v1',
  valuationId: Result.getOrThrow(canonicalHashV1Result('valuation')),
  accountId,
  sourceHash: Result.getOrThrow(canonicalHashV1Result('valuation-source')),
  cashMicros: account.cashMicros,
  longMarketValueMicros: '0',
  shortMarketValueMicros: '0',
  equityMicros: account.equityMicros,
  asOf: observedAt,
}

const writeResult = (persisted: BrokerSnapshot): ReconciliationWriteResult => ({
  reconciliation: {
    schemaVersion: 'bayn.paper-reconciliation.v1',
    reconciliationId,
    accountId,
    expectedHash: Result.getOrThrow(canonicalHashV1Result('expected-state')),
    observedHash: Result.getOrThrow(canonicalHashV1Result('expected-state')),
    contentHash: Result.getOrThrow(canonicalHashV1Result('reconciliation-content')),
    status: ReconciliationStatus.Exact,
    discrepancies: [],
    reconciledAt: persisted.reconciledAt,
  },
  metrics: {
    brokerPollAgeMs: 123,
    oldestUnknownMutationAgeMs: 456,
    cashDifferenceMicros: '0',
    positionDifferenceMicros: '0',
    equityDifferenceMicros: '0',
    accountingExact: true,
    discrepancyCount: 0,
  },
  accountingHash,
  riskContext: {
    tradingDate: '2026-07-30',
    authority: null,
    authorityObservedAt: null,
    unknownMutationCount: 0,
    dailyTradedNotionalMicros: '0',
    dayStartEquityMicros: account.equityMicros,
    peakEquityMicros: account.equityMicros,
  },
})

const store: ReconciliationPersistence = {
  events: {
    completeHistory: () => Effect.succeed(new Set()),
    ingest: (input) =>
      Effect.succeed({
        eventId: Result.getOrThrow(canonicalHashV1Result(input.sourceEventId)),
        sourceSequence: '1',
        deduplicated: false,
      }),
    ingestPositions: (input) =>
      Effect.succeed({
        snapshotId: Result.getOrThrow(canonicalHashV1Result(input.sourceHash)),
        eventIds: [],
        deduplicated: false,
      }),
  },
  accounting: {
    account: () => Effect.die(new Error('empty successful reconciliation must not account a fill')),
  },
  valuation: {
    value: () => Effect.succeed(valuation),
    hasAccountBaseline: () => Effect.die(new Error('empty successful reconciliation must not read a baseline')),
  },
  reconciliation: {
    retainCashReporting: () => Effect.void,
    bindings: (boundAccountId) => {
      expect(boundAccountId).toBe(accountId)
      return Effect.succeed([])
    },
    reconcile: (_, snapshot) =>
      snapshot.pipe(
        Effect.map((snapshot) => {
          expect(snapshot.account.accountId).toBe(accountId)
          return { snapshot, persisted: writeResult(snapshot) }
        }),
      ),
  },
  authorityRestriction: {
    restrictAuthority: () => Effect.die(new Error('successful reconciliation must not restrict authority')),
  },
}

describe('simulation reconciliation persistence logging', () => {
  test('rejects conflicting precision before posting a newly observed fill', async () => {
    const { snapshot: cut } = observedBrokerSnapshotFixture(accountId, observedAt, '2026-07-30T10:07:59.000000Z')
    Object.assign(cut.history.orders.rows[0]!.value, { limitPriceMicros: '200000000' })
    const conflict = new ExecutionStoreError({
      operation: 'reconciliation',
      failure: 'invariant',
      message: 'conflicting precision',
    })
    const failure = await Effect.runPromise(
      Effect.flip(
        persistStableSnapshot(
          {
            ...store,
            valuation: { ...store.valuation, hasAccountBaseline: () => Effect.succeed(true) },
            reconciliation: { ...store.reconciliation, retainCashReporting: () => Effect.fail(conflict) },
          },
          cut,
          Effect.succeed(observedAt),
        ),
      ),
    )
    expect(failure).toBe(conflict)
  })

  test('keeps raw broker identity internal while excluding it from the successful reconciliation log', async () => {
    const logs: Array<{
      readonly message: unknown
      readonly annotations: Record<string, unknown>
      readonly renderedCause: string
    }> = []
    const logger = Logger.make<unknown, void>((entry) => {
      logs.push({
        message: entry.message,
        annotations: { ...entry.fiber.getRef(References.CurrentLogAnnotations) },
        renderedCause: Cause.pretty(entry.cause),
      })
    })

    const result = await Effect.runPromise(
      persistStableSnapshot(store, snapshot, Effect.succeed(observedAt)).pipe((self) =>
        provideTestLayer(self, Logger.layer([logger])),
      ),
    )

    expect(result.report.reconciliation.accountId).toBe(accountId)
    expect(result.brokerState.account.accountId).toBe(accountId)

    const completed = logs.find((entry) =>
      JSON.stringify(entry.message).includes('Broker account reconciliation completed'),
    )
    expect(completed).toBeDefined()
    if (completed === undefined) return expect.unreachable('successful reconciliation log was not captured')

    expect(JSON.stringify(completed.message)).not.toContain(accountId)
    expect(JSON.stringify(completed.annotations)).not.toContain(accountId)
    expect(completed.renderedCause).not.toContain(accountId)
    expect(completed.annotations).toMatchObject({
      status: ReconciliationStatus.Exact,
      reconciliationId,
      orderCount: 0,
      fillCount: 0,
      discrepancyCount: 0,
      brokerPollAgeMs: 123,
      oldestUnknownMutationAgeMs: 456,
      accountingExact: true,
    })
  })
})

test('reuses only current immutable normalization and still checks baseline and trading day', async () => {
  const observation = observedBrokerSnapshotFixture(accountId, observedAt, observedAt)
  Object.assign(observation.snapshot.history.orders.rows[0]!.value, { limitPriceMicros: '200000000' })
  freezeVerifiedBrokerObservation(observation)
  const { snapshot } = observation
  let hasBaseline = true
  let fingerprintReads = 0
  let fp = 'opening'
  const intentId = 'd'.repeat(64)
  const sql = ((strings: TemplateStringsArray) =>
    Effect.sync(() => {
      if (strings.join('').includes(' AS fp')) {
        fingerprintReads++
        return [{ fp }]
      }
      return fp === 'opening'
        ? []
        : [
            {
              intent_id: intentId,
              client_order_id: 'client-order',
              symbol: 'AAPL',
              quantity_atoms: '1000000000',
              protection: null,
              command: null,
              command_hash: null,
            },
          ]
    })) as unknown as PgClient.PgClient
  const current: ReconciliationPersistence = {
    ...store,
    events: {
      ...store.events,
      completeHistory: (history) => Effect.succeed(new Set(history.map((event) => event.sourceEventId))),
    },
    valuation: { ...store.valuation, hasAccountBaseline: () => Effect.sync(() => hasBaseline) },
    reconciliation: {
      ...store.reconciliation,
      bindings: (account) => readIntentBindings(sql, account).pipe(Effect.orDie),
    },
  }

  await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* prepareNormalizedSnapshot(current, snapshot)
      expect(first).toEqual(Result.getOrThrow(normalizeSnapshot(snapshot, [])))
      expect(yield* prepareNormalizedSnapshot(current, snapshot)).toBe(first)
      expect(Reflect.set(first.orderEvents[0]!, 'intentId', intentId)).toBe(false)
      expect(fingerprintReads).toBe(2)

      fp = 'new-binding'
      const rebound = yield* prepareNormalizedSnapshot(current, snapshot)
      expect(rebound.orderEvents[0]?.order.intentId).toBe(intentId)
      expect(rebound.fillEvents[0]?.fill.intentId).toBe(intentId)
      expect(yield* prepareNormalizedSnapshot(current, snapshot)).toBe(rebound)
      expect(yield* prepareNormalizedSnapshot(current, structuredClone(snapshot))).not.toBe(rebound)

      hasBaseline = false
      expect(yield* Effect.flip(prepareNormalizedSnapshot(current, snapshot))).toMatchObject({
        failure: { reason: 'AccountBaselineMissing' },
      })
      hasBaseline = true
      expect(
        yield* Effect.flip(persistStableSnapshot(current, snapshot, Effect.succeed('2026-07-31T10:08:00.000Z'))),
      ).toMatchObject({
        failure: { reason: 'TradingDayChanged' },
      })
    }),
  )
})
