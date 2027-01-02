import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { NodeServices } from '@effect/platform-node'
import { PgClient, PgMigrator } from '@effect/sql-pg'
import { Cause, Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime, Redacted, Result, Schema, Tracer } from 'effect'
import type { Statement } from 'effect/sql/Statement'

import {
  fillObservation,
  orderObservation,
  orderSourceContentHashResult,
  sourceTimestamp,
  type BrokerEventInput,
  type FillEventInput,
  type PositionEventInput,
  type PositionSnapshotInput,
} from '../broker/observations'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import type { RuntimeConfig } from '../config/model'
import { operationalError, type OperationalError } from '../errors'
import { BrokerAccess, noCapitalAuthority } from '../execution/authority'
import {
  AccountStatus,
  Authority,
  Broker,
  DiscrepancyKind,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TimeInForce,
  type AccountSnapshot,
} from '../execution/contracts'
import { WriterFence, WriterFenceError, WriterFenceLive } from '../execution/writer-fence'
import { executionMandateFailureRestrictionPrefix } from '../execution/mandate'
import { canonicalHashV1Result, sha256 } from '../hash'
import { readExecutionQuality } from '@/tools/reports/scorecard/execution-quality-postgres'
import { buildScorecard } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import { Journal, type JournalService } from '../ledger'
import { makeBrokerEventInterpreter } from './execution-store/broker-events'
import { makeExecutionPersistence } from './execution-store/postgres'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../testing/postgres-template.test-support'
import { config as fixtureConfig, provenance } from '../testing/runtime-fixtures'
import { overnightFees } from '../testing/overnight-fees.test-support'
import {
  AuthorityGenerationStore,
  AuthorityRestrictionStore,
  BrokerEventStore,
  ExecutionStoreError,
  FillAccountingStore,
  IntentBindingStore,
  ReconciliationStore,
  type ReconciliationStoreShape,
  ValuationStore,
} from './execution-store/contract'
import { BrokerProjectionStoreLive, ExecutionStoreLive } from './execution-store'
import { PostgresClientLive } from './postgres-client'
import { cycleEvidenceReaders } from '../../migrations/0295_cycle_evidence_references'
import { postgresMigrations } from './postgres-migrations'
import cashSettlementMigration from '../../migrations/0112_broker_cash_settlements'
import brokerOrderVersions from '../../migrations/0294_broker_order_versions'
import { migrationLoader } from './migrations'
import { prepareFeeAccrual } from '../accounting/fee-accrual'
import { brokerFeeLedgerPlan } from '../accounting/domain'
import { hashLedgerPlanResult } from '../ledger-plan'
import type { LedgerPlan } from '../ledger-plan'
import { reportedCashMicros } from '../broker/alpaca/cash-reporting'
import {
  BrokerRead,
  OrderStatus as AlpacaOrderStatus,
  OrderSide as AlpacaOrderSide,
  type BrokerReadShape,
  type FeeActivity,
} from '../broker/alpaca/model'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import type { Observed, StableBrokerSnapshot } from '../reconciliation/broker-reconciler-model'
import { resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { makeObservedEntryFixture, prepareObservedBatchRequests } from '../jev/xenon-observed.test-support'
import { quantityScale } from '../quantity'
import {
  reconciledStateHash,
  settledOrderTailHash,
  settledOrderTailSchemaVersion,
  stripOrderObservedAt,
} from '../reconciliation/broker-model'
import { buildReconciliationPass, persistStableSnapshot } from '../reconciliation/broker-persistence'
import { ReconciliationClock, runOnce } from '../reconciler'
import {
  readAccountingHistory,
  makeReconciliation,
  ReconciliationStoreError,
  verifyBrokerStateVersion,
  type BrokerSnapshot,
} from './reconciliation'
import { readReconciliationOrders } from './reconciliation/order-history'
import { readReconciliationFingerprints } from './reconciliation/fingerprints'
import { retainAccountCashReporting, readOpeningCash } from './account-baseline'
import { prepareFeeActivities, postBrokerFeePlans } from './broker-fees'
import { postCashSettlements, prepareCashSettlements, readCashSettlements } from './cash-settlements'
import { makeAccountingHistoryVerifier } from '../reconciliation/algebra'
import { readForwardPerformancePostgres } from '../forward-performance/postgres/read'
import { makeCycleStore } from '../cycle/store/postgres'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { makeIntradayCycleDraft } from '../cycle/runner/calendar-decisions'
import { continuousMarketHours, continuousExecutionPolicy, tradingWindow } from '../market-hours'
import { candidateJevProtocolV61Identity, defaultJevProtocolDocument } from '../jev/protocol'
import {
  cashAccrualReportingOffsetMicros,
  prepareObservedCoinFees,
  prepareObservedCashFees,
  readFeeAccruals,
  postFeeAccruals,
} from './fee-accruals'
import { resetAndMigratePostgresSchemaWhere } from '../testing/postgres-schema.test-support'

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const accountId = 'paper-account-execution-store'
const observedAt = '2026-08-28T14:31:00.000Z'
const occurredAt = '2026-08-28T14:30:59.000Z'
const hash = (value: string): string => Result.getOrThrow(canonicalHashV1Result({ value }))
const reconcileSnapshot = (store: ReconciliationStoreShape, snapshot: BrokerSnapshot) =>
  store
    .reconcile(snapshot.account.accountId, Effect.succeed({ ...snapshot, ledgerPostingRequired: false }))
    .pipe(Effect.map((result) => result.persisted))
const brokerIdentity = Result.getOrThrow(
  makeBrokerIdentity({
    schemaVersion: 'bayn.broker-identity.v2',
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Sandbox,
    accountId,
  }),
)
const makeConfig = (url: string): RuntimeConfig => ({
  ...fixtureConfig,
  operationTimeoutMs: 5_000,
  execution: {
    brokerIdentity,
    brokerAccess: BrokerAccess.ReadOnly,
    capitalAuthority: noCapitalAuthority,
  },
  postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
})

interface JournalControl {
  failPosts: boolean
  postCount: number
  beforePost?: Effect.Effect<void, OperationalError>
  verifyAccount?: Effect.Effect<boolean, OperationalError>
}

const journal = (control: JournalControl): JournalService => ({
  post: () =>
    Effect.gen(function* () {
      control.postCount += 1
      if (control.beforePost !== undefined) yield* control.beforePost
      if (control.failPosts)
        return yield* operationalError({
          component: 'journal',
          operation: 'post',
          message: 'injected TigerBeetle failure',
        })
    }),
  verifyAccount: () => control.verifyAccount ?? Effect.succeed(true),
  journalAndReconcile: () => Effect.die(new Error('unexpected simulation journal call')),
  check: Effect.void,
  checkRun: () => Effect.void,
})

const makeRuntime = (config: RuntimeConfig, control: JournalControl) =>
  ManagedRuntime.make(
    ExecutionStoreLive(config).pipe(
      Layer.provideMerge(WriterFenceLive),
      Layer.provideMerge(Layer.succeed(Journal, journal(control))),
      Layer.provideMerge(PostgresClientLive(config)),
      Layer.provide(NodeServices.layer),
    ),
  )

const accountEvent = (
  sourceEventId = 'account-response-1',
): Extract<BrokerEventInput, { readonly _tag: 'Account' }> => {
  const account = {
    schemaVersion: 'bayn.paper-account-snapshot.v2' as const,
    cryptoFeeTier: null,
    accountId,
    status: AccountStatus.Active,
    currency: 'USD' as const,
    cashMicros: '1000000000',
    equityMicros: '1150000000',
    buyingPowerMicros: '2000000000',
    observedAt,
  }
  return {
    _tag: 'Account',
    broker: Broker.Alpaca,
    accountId,
    sourceEventId,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ sourceEventId, account })),
    occurredAt,
    observedAt,
    account,
  }
}

const flatAccountEvent = (): Extract<BrokerEventInput, { readonly _tag: 'Account' }> => {
  const event = accountEvent('flat-account-response')
  const account = { ...event.account, equityMicros: event.account.cashMicros }
  return {
    ...event,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ sourceEventId: event.sourceEventId, account })),
    account,
  }
}

const overnightGrant = (config: RuntimeConfig, at: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const generationHash = hash('overnight-fees')
    const store = yield* makeExecutionPersistence(
      {
        ...config,
        build: {
          ...config.build,
          strategyBehaviorHash: candidateJevProtocolV61Identity.behaviorHash,
          strategyParameterHash: candidateJevProtocolV61Identity.parameterHash,
        },
        alpaca: { expectedAccountId: accountId, authorityGenerationHash: generationHash },
      },
      { now: sql`${at}::timestamptz` },
    )
    const observe = yield* store.authorityGeneration.readOrInitializeObserveAuthority({
      generationHash,
      maximum: Authority.Observe,
    })
    const planHash = hash('research-plan')
    const activate = store.capitalGrantLifecycle.activateResearchCapitalGrant(
      {
        schemaVersion: 'bayn.research-paper-grant-proof.v1',
        grant: { _tag: 'Research', planHash },
        activationSourceRevision: provenance.sourceRevision,
        activationImageRepository: provenance.image.repository,
        activationImageDigest: provenance.image.digest,
        strategyName: 'jev',
        strategyBehaviorHash: candidateJevProtocolV61Identity.behaviorHash,
        strategyParameterHash: candidateJevProtocolV61Identity.parameterHash,
        strategyParameterSchemaVersion: candidateJevProtocolV61Identity.schemaVersion,
        strategyProtocolHash: candidateJevProtocolV61Identity.protocolHash,
        accountId,
        brokerIdentityHash: brokerIdentity.identityHash,
        riskPolicyHash: hash('risk'),
        proofPlanHash: planHash,
      },
      generationHash,
    )
    return { observe, activate }
  })

const overnightFeePass = (
  scenario: (typeof overnightFees)[number],
  at: string,
  cashMicros: string,
  complete = Effect.void,
) => {
  const { snapshot } = observedBrokerSnapshotFixture(accountId, at)
  const first = at === scenario.accountAt
  const evidence = (name: string, observedAt = at) => ({
    requestId: name,
    contentHash: hash(`${name}:${observedAt}`),
    observedAt,
    status: 200,
  })
  const fees =
    at < scenario.accountAt
      ? []
      : scenario.debits.map((netAmountMicros, index) => ({
          value: { accountId, activityId: `${scenario.date}::fee-${index}`, date: scenario.date, netAmountMicros },
          evidence: evidence('fees', first ? scenario.firstSeen : at),
        }))
  const cut: StableBrokerSnapshot = {
    ...snapshot,
    account: {
      value: {
        ...snapshot.account.value,
        cashReportingQuantumMicros: cashMicros.endsWith('0000') ? '10000' : '1',
        cashMicros,
        buyingPowerMicros: cashMicros,
        equityMicros: cashMicros,
      },
      evidence: evidence('account'),
    },
    positions: { ...snapshot.positions, evidence: evidence('positions') },
    history: { ...snapshot.history, fees },
  }
  const unexpected = Effect.die('unexpected read outside the projected fee cut')
  const fresh: BrokerReadShape = {
    account: unexpected,
    positions: unexpected,
    orders: () => unexpected,
    feeActivities: () => unexpected,
    fillActivities: () => unexpected,
    accountConfiguration: unexpected,
    assetBySymbol: () => unexpected,
    orderById: () => unexpected,
    orderByClientId: () => unexpected,
    marketCalendar: () => unexpected,
  }
  return runOnce.pipe(
    Effect.provideService(BrokerRead, {
      ...fresh,
      projection: {
        fresh,
        invalidate: unexpected,
        reconciliationSnapshot: Effect.succeed({ snapshot: cut, complete }),
        submissionSnapshot: () => unexpected,
        withMutation: (effect) => effect,
      },
    }),
    Effect.provideService(ReconciliationClock, Effect.succeed(first ? scenario.passAt : at)),
  )
}

const order = () => ({
  schemaVersion: 'bayn.order.v3' as const,
  accountId,
  brokerOrderId: 'order-1',
  clientOrderId: 'client-order-1',
  symbol: 'NVDA',
  side: OrderSide.Buy,
  orderType: OrderType.Market,
  timeInForce: TimeInForce.Day,
  quantityAtoms: '3000000000',
  filledQuantityAtoms: '0',
  status: OrderStatus.New,
  observedAt,
})

const orderEvent = (): Extract<BrokerEventInput, { readonly _tag: 'Order' }> => {
  const observedOrder = order()
  return {
    _tag: 'Order',
    broker: Broker.Alpaca,
    accountId,
    sourceEventId: 'order:order-1:2026-08-28T14:30:59.000000000Z',
    contentHash: Result.getOrThrow(canonicalHashV1Result(observedOrder)),
    occurredAt,
    observedAt,
    sourceTimestamp: '2026-08-28T14:30:59.000000000Z',
    order: observedOrder,
  }
}

const versionedOrderEvent = (updatedAt: string, value: ReturnType<typeof orderEvent>['order'] = order()) => ({
  ...orderEvent(),
  sourceEventId: `order:${value.brokerOrderId}:${updatedAt}`,
  sourceTimestamp: Result.getOrThrow(sourceTimestamp(updatedAt)),
  contentHash: Result.getOrThrow(orderSourceContentHashResult(value, updatedAt)),
  occurredAt: `${updatedAt.slice(0, 23)}Z`,
  observedAt: value.observedAt,
  order: value,
})

const positionEvent = (
  sourceHash: string,
  symbol: string,
  quantityAtoms: string,
  marketValueMicros: string,
): PositionEventInput => {
  const position = {
    schemaVersion: 'bayn.position.v2' as const,
    costBasisMicros: ((BigInt(quantityAtoms) * BigInt('100000000')) / 1_000_000_000n).toString(),
    accountId,
    symbol,
    quantityAtoms,
    averageEntryPriceMicros: '100000000',
    marketPriceMicros: '100000000',
    marketValueMicros,
    unrealizedPnlMicros: '0',
    observedAt,
  }
  return {
    _tag: 'Position',
    broker: Broker.Alpaca,
    accountId,
    sourceEventId: `position:${sourceHash}:${observedAt}:${symbol}`,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ sourceHash, position })),
    occurredAt: observedAt,
    observedAt,
    position,
  }
}

const positionSnapshot = (sourceHash: string, positions: readonly PositionEventInput[]): PositionSnapshotInput => ({
  accountId,
  sourceHash,
  observedAt,
  positions,
})

const fillEvent = (id: string, side: OrderSide, quantityAtoms: string, priceMicros: string): FillEventInput => {
  const timestamp = Result.getOrThrow(sourceTimestamp(occurredAt))
  const fill = {
    schemaVersion: 'bayn.fill.v2' as const,
    accountId,
    fillId: id,
    brokerOrderId: `order-${id}`,
    clientOrderId: `client-${id}`,
    symbol: 'NVDA',
    side,
    quantityAtoms,
    priceAtoms: (BigInt(priceMicros) * 1000n).toString(),
    feeMicros: '100',
    occurredAt,
  }

  return {
    _tag: 'Fill',
    broker: Broker.Alpaca,
    accountId,
    sourceEventId: id,
    sourceTimestamp: timestamp,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ fill, timestamp })),
    occurredAt,
    observedAt,
    fill,
  }
}

const retainBrokerCut = (
  account: ReturnType<typeof accountEvent>,
  positions: PositionSnapshotInput,
  options: Partial<
    Pick<
      BrokerSnapshot,
      'cashReportingQuantumMicros' | 'fills' | 'fees' | 'orders' | 'orderOccurredAtById' | 'reconciledAt'
    >
  > = {},
) =>
  Effect.gen(function* () {
    const events = yield* BrokerEventStore
    const accountReceipt = yield* events.ingest(account)
    const positionsReceipt = yield* events.ingestPositions(positions)
    const valuation = yield* (yield* ValuationStore).value({
      accountEventId: accountReceipt.eventId,
      positionSnapshotId: positionsReceipt.snapshotId,
    })
    return {
      account: account.account,
      cashReportingQuantumMicros: '1',
      positions: positions.positions.map((event) => event.position),
      positionsObservedAt: positions.observedAt,
      positionSnapshotId: positionsReceipt.snapshotId,
      accountEventId: accountReceipt.eventId,
      orders: [],
      ordersObservedAt: account.observedAt,
      fills: [],
      fees: [],
      valuation,
      reconciledAt: account.observedAt,
      ...options,
    } satisfies BrokerSnapshot
  })

const ingestReconciliationCut = (openPosition: boolean, ledgerPostingRequired: boolean) => {
  const sourceHash = hash('prepared-reconciliation-cut')
  return retainBrokerCut(
    openPosition ? accountEvent() : flatAccountEvent(),
    positionSnapshot(sourceHash, openPosition ? [positionEvent(sourceHash, 'NVDA', '1500000000', '150000000')] : []),
  ).pipe(Effect.map((cut) => ({ ...cut, ledgerPostingRequired })))
}

const tracePostgresCommits = () => {
  const commits: string[] = []
  const leaseChecks: string[] = []
  const tracer = Tracer.make({
    span(options) {
      if (options.name === 'bayn.postgres.commit') commits.push(options.name)
      if (options.name === 'bayn.postgres.writer-lease.check') leaseChecks.push(options.name)
      return new Tracer.NativeSpan(options)
    },
  })
  return { commits, leaseChecks, tracer }
}

const committedPreparationCounts = Effect.scoped(
  Effect.gen(function* () {
    const observer = yield* (yield* PgClient.PgClient).reserve
    return yield* observer.executeValues(
      `SELECT
  (SELECT count(*)::integer FROM account_snapshots),
  (SELECT count(*)::integer FROM account_cash_reporting),
  (SELECT count(*)::integer FROM position_snapshots),
  (SELECT count(*)::integer FROM positions),
  (SELECT count(*)::integer FROM valuations),
  (SELECT count(*)::integer FROM reconciliations)`,
      [],
    )
  }),
)

describePostgres('PostgreSQL execution persistence', () => {
  const journalControl: JournalControl = { failPosts: false, postCount: 0 }
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let config: RuntimeConfig
  let runtime: ReturnType<typeof makeRuntime>

  beforeAll(async () => {
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const initializer = makeRuntime(makeConfig(url), journalControl)
      try {
        await initializer.runPromise(postgresMigrations.pipe(Effect.provide(NodeServices.layer)))
      } finally {
        await initializer.dispose()
      }
    })
  })

  beforeEach(async () => {
    journalControl.failPosts = false
    journalControl.postCount = 0
    delete journalControl.beforePost
    delete journalControl.verifyAccount
    database = await template.clone()
    config = makeConfig(database.url)
    runtime = makeRuntime(config, journalControl)
  })

  afterEach(async () => {
    try {
      await runtime?.dispose()
    } finally {
      await database?.dispose()
    }
  })

  afterAll(async () => template?.dispose())

  test('builds the broker projector store without a financial journal', async () => {
    const projection = ManagedRuntime.make(
      BrokerProjectionStoreLive.pipe(
        Layer.provideMerge(WriterFenceLive),
        Layer.provideMerge(PostgresClientLive(config)),
        Layer.provide(NodeServices.layer),
      ),
    )
    try {
      expect(
        await projection.runPromise(
          Effect.gen(function* () {
            yield* BrokerEventStore
            return yield* (yield* IntentBindingStore).bindings(accountId)
          }),
        ),
      ).toEqual([])
    } finally {
      await projection.dispose()
    }
  })

  test('initializes, replays, and restricts one broker-bound OBSERVE generation', async () => {
    const generationHash = hash('observe-generation')
    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const authority = yield* AuthorityGenerationStore
        const restriction = yield* AuthorityRestrictionStore
        if (
          authority.readOrInitializeObserveAuthority === undefined ||
          authority.readAuthorityState === undefined ||
          authority.readAuthorityGenerationLineage === undefined
        ) {
          return yield* Effect.die(new Error('live authority persistence is incomplete'))
        }
        const initial = yield* authority.readOrInitializeObserveAuthority({
          generationHash,
          maximum: Authority.Observe,
        })
        const replay = yield* authority.readOrInitializeObserveAuthority({
          generationHash,
          maximum: Authority.Observe,
        })
        const lineage = yield* authority.readAuthorityGenerationLineage(generationHash)
        yield* restriction.restrictAuthority('reconciliation pass incomplete', '2026-08-28T14:31:00.000Z')
        yield* restriction.restrictAuthority(
          `reconciliation discrepancy ${hash('first-discrepancy')}`,
          '2026-08-28T14:32:00.000Z',
        )
        yield* restriction.restrictAuthority(
          `reconciliation discrepancy ${hash('first-discrepancy')}`,
          '2026-08-28T14:33:00.000Z',
        )
        yield* restriction.restrictAuthority(
          `reconciliation discrepancy ${hash('next-discrepancy')}`,
          '2026-08-28T14:33:00.000Z',
        )
        const restricted = yield* authority.readAuthorityState
        yield* restriction.restrictAuthority(
          `${executionMandateFailureRestrictionPrefix} permanent failure`,
          '2026-08-28T14:34:00.000Z',
        )
        const promoted = yield* authority.readAuthorityState
        yield* restriction.restrictAuthority('operator hold', '2026-08-28T14:35:00.000Z')
        const held = yield* authority.readAuthorityState
        yield* restriction.restrictAuthority(
          `${executionMandateFailureRestrictionPrefix} later automatic failure`,
          '2026-08-28T14:36:00.000Z',
        )
        return {
          initial,
          replay,
          lineage,
          restricted,
          promoted,
          held,
          afterLaterFailure: yield* authority.readAuthorityState,
        }
      }),
    )

    expect(result.initial).toMatchObject({
      generationHash,
      maximum: Authority.Observe,
      effective: Authority.Observe,
      kill: KillState.Clear,
      version: 1,
    })
    expect(result.replay).toEqual(result.initial)
    expect(result.lineage).toEqual({
      generationHash,
      previousGenerationHash: null,
      maximum: Authority.Observe,
    })
    expect(result.restricted).toMatchObject({
      generationHash,
      effective: Authority.Observe,
      kill: KillState.Active,
      reason: `reconciliation discrepancy ${hash('first-discrepancy')}`,
      version: 3,
    })
    expect(result.promoted).toMatchObject({
      effective: Authority.Observe,
      kill: KillState.Active,
      reason: `${executionMandateFailureRestrictionPrefix} permanent failure`,
      version: 4,
    })
    expect(result.held).toMatchObject({
      effective: Authority.Observe,
      kill: KillState.Active,
      reason: 'operator hold',
      version: 5,
    })
    expect(result.afterLaterFailure).toEqual(result.held)
  })

  test('deduplicates broker observations and derives valuation from one complete position snapshot', async () => {
    const sourceHash = hash('positions-response-1')
    const positions = [
      positionEvent(sourceHash, 'NVDA', '2000000000', '200000000'),
      positionEvent(sourceHash, 'AMD', '-500000', '-50000000'),
    ] as const
    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const events = yield* BrokerEventStore
        const valuations = yield* ValuationStore
        const baselineBefore = yield* valuations.hasAccountBaseline(accountId)
        const account = accountEvent()
        const accountReceipt = yield* events.ingest(account)
        const accountReplay = yield* events.ingest(account)
        const accountConflict = yield* events
          .ingest({ ...account, contentHash: hash('conflicting-account-content') })
          .pipe(Effect.flip)
        const standalonePosition = yield* events.ingest(positions[0]).pipe(Effect.flip)
        const snapshot = yield* events.ingestPositions(positionSnapshot(sourceHash, positions))
        const snapshotReplay = yield* events.ingestPositions(positionSnapshot(sourceHash, positions))
        const valuation = yield* valuations.value({
          accountEventId: accountReceipt.eventId,
          positionSnapshotId: snapshot.snapshotId,
        })
        const valuationReplay = yield* valuations.value({
          accountEventId: accountReceipt.eventId,
          positionSnapshotId: snapshot.snapshotId,
        })
        const sql = yield* PgClient.PgClient
        const [counts] = yield* sql<{ events: number; snapshots: number; valuations: number }>`
          SELECT
            (SELECT count(*)::integer FROM broker_events) AS events,
            (SELECT count(*)::integer FROM position_snapshots) AS snapshots,
            (SELECT count(*)::integer FROM valuations) AS valuations
        `
        return {
          baselineBefore,
          baselineAfter: yield* valuations.hasAccountBaseline(accountId),
          accountReceipt,
          accountReplay,
          accountConflict,
          standalonePosition,
          snapshot,
          snapshotReplay,
          valuation,
          valuationReplay,
          counts,
        }
      }),
    )

    expect(result.baselineBefore).toBeFalse()
    expect(result.baselineAfter).toBeTrue()
    expect(result.accountReplay).toEqual({ ...result.accountReceipt, deduplicated: true })
    expect(result.accountConflict).toMatchObject({ operation: 'ingest', failure: 'conflict' })
    expect(result.standalonePosition).toMatchObject({ operation: 'ingest', failure: 'invariant' })
    expect(result.snapshotReplay).toEqual({ ...result.snapshot, deduplicated: true })
    expect(result.valuation).toMatchObject({
      accountId,
      cashMicros: '1000000000',
      longMarketValueMicros: '200000000',
      shortMarketValueMicros: '-50000000',
      equityMicros: '1150000000',
    })
    expect(result.valuationReplay).toEqual(result.valuation)
    expect(result.counts).toEqual({ events: 3, snapshots: 1, valuations: 1 })
  })

  test('selects the highest numeric sequence only among tied latest provider versions', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const events = yield* BrokerEventStore
        const winner = '0'.repeat(64)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (const [id, sequence, suffix] of [
              ['f'.repeat(64), 9, '59.0'],
              [winner, 10, '59.000000000'],
              ['e'.repeat(64), 11, '58.000000000'],
            ] as const) {
              const time = `2026-08-28T14:30:${suffix}Z`
              yield* sql`INSERT INTO broker_events (
                event_id, schema_version, content_hash, normalized_content_hash, event_kind, broker,
                account_id, source_event_id, source_sequence, occurred_at, observed_at
              ) VALUES (${id}, 'bayn.paper-broker-event.v1', ${id}, ${id}, 'ORDER', 'ALPACA', ${accountId},
                ${`order:order-1:${time}`}, ${sequence}, ${time}, ${observedAt})`
              yield* sql`INSERT INTO orders (event_id, account_id, schema_version, broker_order_id, client_order_id,
                symbol, side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms, status, broker_updated_at)
                VALUES (${id}, ${accountId}, 'bayn.order.v3', 'order-1', 'client-order-1', 'NVDA', 'BUY', 'MARKET',
                  'DAY', 3000000000, 0, 'NEW', ${Result.getOrThrow(sourceTimestamp(time))})`
            }
          }),
        )
        const stale = yield* events.ingest(versionedOrderEvent('2026-08-28T14:30:57.000000000Z'))
        expect(stale).toMatchObject({ eventId: winner, sourceSequence: '10', superseded: true })
      }),
    )
  })

  test('keeps order state monotonic at full provider precision across stream and snapshot ingestion', async () => {
    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const events = yield* BrokerEventStore
        const sql = yield* PgClient.PgClient
        const canonicalOccurredAt = '2026-08-28T14:31:01.000Z'
        const currentOrder = {
          ...orderEvent(),
          sourceEventId: 'order:order-1:2026-08-28T14:31:01.000900000Z',
          sourceTimestamp: '2026-08-28T14:31:01.000900000Z',
          occurredAt: canonicalOccurredAt,
          observedAt: canonicalOccurredAt,
          order: {
            ...order(),
            filledQuantityAtoms: order().quantityAtoms,
            status: OrderStatus.Filled,
            observedAt: canonicalOccurredAt,
          },
        }
        const current = {
          ...currentOrder,
          contentHash: Result.getOrThrow(canonicalHashV1Result(currentOrder.order)),
        }
        const delayedOrder = {
          ...orderEvent(),
          sourceEventId: 'order:order-1:2026-08-28T14:31:01.000100000Z',
          sourceTimestamp: '2026-08-28T14:31:01.000100000Z',
          occurredAt: canonicalOccurredAt,
          observedAt: canonicalOccurredAt,
          order: { ...order(), observedAt: canonicalOccurredAt },
        }
        const delayed = {
          ...delayedOrder,
          contentHash: Result.getOrThrow(canonicalHashV1Result(delayedOrder.order)),
        }
        const receipt = yield* events.ingest(current)
        const superseded = yield* events.ingest(delayed)
        const staleSnapshot = yield* events.completeHistory([delayed]).pipe(Effect.flip)
        const retained = yield* sql`
          SELECT observed.status, observed.broker_updated_at
          FROM orders AS observed JOIN broker_events AS event USING (event_id)
          WHERE observed.account_id = ${accountId} AND observed.broker_order_id = ${current.order.brokerOrderId}
          ORDER BY event.source_sequence`
        return {
          receipt,
          superseded,
          staleSnapshot,
          retained,
        }
      }),
    )
    expect(result.superseded).toEqual({ ...result.receipt, deduplicated: true, superseded: true })
    expect(result.staleSnapshot).toMatchObject({
      operation: 'ingest',
      failure: 'conflict',
      message: expect.stringContaining('older than the retained provider version'),
    })
    expect(result.retained).toEqual([
      { status: OrderStatus.Filled, broker_updated_at: '2026-08-28T14:31:01.000900000Z' },
    ])
  })

  test.each([
    { name: 'with a nonzero nanosecond tail', retainedTimestamp: '2026-08-28T14:30:59.000900123Z' },
    { name: 'with a zero nanosecond tail', retainedTimestamp: '2026-08-28T14:30:59.000900000Z' },
  ])('treats a matching REST microsecond order as the retained stream nanosecond version $name', async (fixture) => {
    const restTimestamp = '2026-08-28T14:30:59.000900Z'
    const retainedOrder = { ...order(), orderType: OrderType.Limit, limitPriceMicros: '100000000' }
    const retained = versionedOrderEvent(fixture.retainedTimestamp, retainedOrder)
    const rest = versionedOrderEvent(restTimestamp, retainedOrder)
    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const events = yield* BrokerEventStore
        const sql = yield* PgClient.PgClient
        const receipt = yield* events.ingest(retained)
        const complete = yield* events.completeHistory([rest])
        const replay = yield* events.ingest(rest)
        const conflicts = yield* Effect.forEach(
          [{ status: OrderStatus.Canceled }, { quantityAtoms: '4000000000' }, { limitPriceMicros: '101000000' }],
          (change) =>
            events
              .completeHistory([versionedOrderEvent(restTimestamp, { ...retainedOrder, ...change })])
              .pipe(Effect.flip),
        )
        const rows = yield* sql`
          SELECT observed.status, observed.broker_updated_at
          FROM orders AS observed JOIN broker_events AS event USING (event_id)
          WHERE observed.account_id = ${accountId} AND observed.broker_order_id = ${retainedOrder.brokerOrderId}
          ORDER BY event.source_sequence
        `
        return { receipt, complete, replay, conflicts, rows }
      }),
    )
    expect(result.complete).toEqual(new Set([rest.sourceEventId]))
    expect(result.replay).toEqual({ ...result.receipt, deduplicated: true, superseded: true })
    for (const conflict of result.conflicts)
      expect(conflict).toMatchObject({ operation: 'ingest', failure: 'conflict' })
    expect(result.rows).toEqual([{ status: OrderStatus.New, broker_updated_at: fixture.retainedTimestamp }])
  })

  test('skips precision-equivalent order ingests when persisting a stable REST snapshot', async () => {
    const { snapshot: base } = observedBrokerSnapshotFixture(accountId, observedAt, '2026-08-28T14:30:59.000900Z')
    const orders = base.history.orders.rows.flatMap((row) =>
      [0, 1].map((index) => ({
        ...row,
        value: {
          ...row.value,
          brokerOrderId: `order-${index}`,
          clientOrderId: `client-order-${index}`,
          filledQuantityAtoms: '0',
          limitPriceMicros: '200000000',
          status: AlpacaOrderStatus.Canceled,
        },
      })),
    )
    const snapshot = { ...base, history: { ...base.history, orders: { rows: orders, observedAt }, fills: [] } }
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* makeExecutionPersistence(config)
        const initialize = store.authorityGeneration.readOrInitializeObserveAuthority
        if (initialize === undefined) throw new Error('Missing authority initializer')
        yield* initialize({ generationHash: hash('precision-reconciliation'), maximum: Authority.Observe })
        for (const { value, evidence } of orders) {
          yield* store.events.ingest(
            Result.getOrThrow(orderObservation({ ...value, updatedAt: '2026-08-28T14:30:59.000900123Z' }, evidence)),
          )
        }
        const ingest = spyOn(store.events, 'ingest')
        for (let pass = 0; pass < 2; pass++) {
          const result = yield* persistStableSnapshot(store, snapshot, Effect.succeed(observedAt))
          // These fixture orders have no strategy intents. Reconciliation still records them as discrepancies.
          expect(result.report.reconciliation.status).toBe(ReconciliationStatus.Discrepancy)
          expect(result.report.metrics.discrepancyCount).toBe(orders.length)
          expect(result.brokerState.orders.map((order) => order.brokerOrderId)).toEqual(['order-0', 'order-1'])
        }
        expect(ingest.mock.calls.map(([input]) => input._tag)).toEqual(['Account', 'Account'])
      }),
    )
  })

  test('checks non-latest order versions without requiring a source row for precision equivalents', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const events = yield* BrokerEventStore
        const history = versionedOrderEvent('2026-08-28T14:30:59.000100Z')
        const retained = versionedOrderEvent('2026-08-28T14:30:59.000900123Z')
        const restTimestamp = '2026-08-28T14:30:59.000900Z'
        const rest = versionedOrderEvent(restTimestamp)
        yield* events.ingest(history)
        yield* events.ingest(retained)
        const batch = [retained, history, rest]
        expect(yield* events.completeHistory(batch)).toEqual(new Set(batch.map((input) => input.sourceEventId)))
        const olderConflict = versionedOrderEvent(restTimestamp, { ...order(), quantityAtoms: '4000000000' })
        const historyConflict = { ...history, contentHash: hash('conflicting historical order') }
        const fillCollision = fillEvent(rest.sourceEventId, OrderSide.Buy, '1000000000', '100000000')
        for (const conflictingBatch of [
          [retained, olderConflict],
          [retained, rest, olderConflict],
          [retained, historyConflict],
          [rest, fillCollision],
        ]) {
          const failure = yield* events.completeHistory(conflictingBatch).pipe(Effect.flip)
          expect(failure).toMatchObject({ operation: 'ingest', failure: 'conflict' })
        }
      }),
    )
  })

  test('rejects a reused REST source identity even when it matches the latest stream version', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const events = yield* BrokerEventStore
        const restTimestamp = '2026-08-28T14:30:59.000900Z'
        yield* events.ingest(versionedOrderEvent(restTimestamp, { ...order(), quantityAtoms: '4000000000' }))
        yield* events.ingest(versionedOrderEvent('2026-08-28T14:30:59.000900123Z'))
        const failure = yield* events.completeHistory([versionedOrderEvent(restTimestamp)]).pipe(Effect.flip)
        expect(failure).toMatchObject({
          operation: 'ingest',
          failure: 'conflict',
          message: expect.stringContaining('source identity was reused'),
        })
      }),
    )
  })

  test('rejects an ambient transaction before running reconciliation ingestion', async () => {
    let ingested = false
    await runtime.runPromise(
      Effect.gen(function* () {
        const reconciliation = yield* ReconciliationStore
        const fence = yield* WriterFence
        const failure = yield* Effect.flip(
          fence.transaction(
            reconciliation.reconcile(
              accountId,
              Effect.sync(() => {
                ingested = true
              }).pipe(Effect.andThen(Effect.die('ingestion must remain lazy'))),
            ),
          ),
        )
        expect(failure).toMatchObject({ operation: 'reconciliation', failure: 'invariant' })
        expect(ingested).toBe(false)
        expect(journalControl.postCount).toBe(0)
      }),
    )
  })

  test('reconciles a stable broker cut in two short fenced transactions with unlocked TigerBeetle verification, including replay', async () => {
    const { commits, leaseChecks, tracer } = tracePostgresCommits()
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        let accrualReads = 0
        let precisionWrites = 0
        const monitored = new Proxy(sql, {
          apply(target, receiver, argumentsList) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
            const [text] = statement.compile()
            if (text.includes('FROM broker_fee_accruals a JOIN broker_fee_accrual_cohorts')) accrualReads += 1
            if (text.includes('INSERT INTO account_cash_reporting')) precisionWrites += 1
            return statement
          },
        })
        const store = yield* makeExecutionPersistence(config).pipe(Effect.provideService(PgClient.PgClient, monitored))
        const evidence = (kind: string) => ({
          requestId: `co-commit-${kind}`,
          status: 200,
          contentHash: hash(`co-commit-${kind}`),
          observedAt,
        })
        const { snapshot: base } = observedBrokerSnapshotFixture(accountId, observedAt)
        const snapshot = {
          ...base,
          account: {
            value: {
              ...base.account.value,
              cashMicros: '1000000000',
              equityMicros: '1000000000',
              lastEquityMicros: '1000000000',
              buyingPowerMicros: '1000000000',
            },
            evidence: evidence('account'),
          },
          positions: { ...base.positions, evidence: evidence('positions') },
        }
        for (const replay of [false, true]) {
          commits.length = 0
          leaseChecks.length = 0
          accrualReads = 0
          precisionWrites = 0
          const result = yield* persistStableSnapshot(store, snapshot, Effect.succeed(observedAt)).pipe(
            Effect.provideService(Tracer.Tracer, tracer),
          )
          expect(result.report.reconciliation.status).toBe(ReconciliationStatus.Exact)
          expect(result.brokerState.positions).toEqual([])
          expect(commits, `replay=${replay}`).toHaveLength(2)
          expect(leaseChecks, `replay=${replay}`).toHaveLength(2)
          expect(precisionWrites, `replay=${replay}`).toBe(1)
          expect(accrualReads, `replay=${replay}`).toBe(replay ? 0 : 1)
        }
        const [counts] = yield* sql<{ accounts: number; snapshots: number; reconciliations: number }>`
          SELECT (SELECT count(*)::integer FROM account_snapshots) AS accounts,
            (SELECT count(*)::integer FROM position_snapshots) AS snapshots,
            (SELECT count(*)::integer FROM reconciliations) AS reconciliations`
        expect(counts).toEqual({ accounts: 1, snapshots: 1, reconciliations: 1 })
        const [binding] = yield* sql<{ accountBound: boolean; positionsBound: boolean }>`
          SELECT EXISTS(SELECT 1 FROM account_snapshots a
            WHERE a.event_id=r.account_event_id AND a.account_id=r.account_id) AS "accountBound",
            EXISTS(SELECT 1 FROM position_snapshots p
            WHERE p.snapshot_id=r.position_snapshot_id AND p.account_id=r.account_id) AS "positionsBound"
          FROM reconciliations r WHERE r.account_id=${accountId}`
        expect(binding).toEqual({ accountBound: true, positionsBound: true })
      }),
    )
  })

  test.each([
    {
      name: 'New York midnight',
      before: '2026-10-27T03:59:53.760Z',
      after: '2026-10-27T04:00:17.001Z',
      firstCheckAt: '2026-10-27T04:00:17.001Z',
      freshAt: '2026-10-27T04:00:17.001Z',
      tradingDate: '2026-10-27',
      freshReads: 1,
      succeeds: true,
    },
    {
      name: 'winter New York midnight',
      before: '2026-11-02T04:59:53.760Z',
      after: '2026-11-02T05:00:17.001Z',
      firstCheckAt: '2026-11-02T05:00:17.001Z',
      freshAt: '2026-11-02T05:00:17.001Z',
      tradingDate: '2026-11-02',
      freshReads: 1,
      succeeds: true,
    },
    {
      name: 'UTC midnight within one New York day',
      before: '2026-10-27T23:59:53.760Z',
      after: '2026-10-28T00:00:17.001Z',
      firstCheckAt: '2026-10-28T00:00:17.001Z',
      freshAt: '2026-10-28T00:00:17.001Z',
      tradingDate: '2026-10-27',
      freshReads: 0,
      succeeds: true,
    },
    {
      name: 'New York midnight during persistence',
      before: '2026-10-27T03:59:53.760Z',
      after: '2026-10-27T04:00:17.001Z',
      firstCheckAt: '2026-10-27T03:59:59.000Z',
      freshAt: '2026-10-27T04:00:17.001Z',
      tradingDate: '2026-10-27',
      freshReads: 1,
      succeeds: true,
    },
    {
      name: 'a fresh read that still contains the previous day',
      before: '2026-10-27T03:59:53.760Z',
      after: '2026-10-27T04:00:17.001Z',
      firstCheckAt: '2026-10-27T04:00:17.001Z',
      freshAt: '2026-10-27T03:59:53.760Z',
      tradingDate: '2026-10-27',
      freshReads: 1,
      succeeds: false,
    },
  ])('preserves the daily risk boundary across $name', async (boundary) => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const { before, after } = boundary
        const snapshotAt = (at: string) => {
          const { snapshot } = observedBrokerSnapshotFixture(accountId, at)
          const evidence = (kind: string) => ({
            ...snapshot.account.evidence,
            requestId: `midnight-${kind}-${at}`,
            contentHash: hash(`midnight-${kind}-${at}`),
          })
          return {
            ...snapshot,
            account: { ...snapshot.account, evidence: evidence('account') },
            positions: { ...snapshot.positions, evidence: evidence('positions') },
          }
        }
        const previous = snapshotAt(before)
        const current = snapshotAt(boundary.freshAt)
        const store = {
          events: yield* BrokerEventStore,
          accounting: yield* FillAccountingStore,
          valuation: yield* ValuationStore,
          reconciliation: yield* ReconciliationStore,
          authorityRestriction: yield* AuthorityRestrictionStore,
        }
        const authority = yield* AuthorityGenerationStore
        if (authority.readOrInitializeObserveAuthority === undefined || authority.readAuthorityState === undefined)
          return yield* Effect.die(new Error('live authority persistence is incomplete'))
        const initial = yield* authority.readOrInitializeObserveAuthority({
          generationHash: hash('midnight-reconciliation-generation'),
          maximum: Authority.Observe,
        })
        yield* persistStableSnapshot(store, previous, Effect.succeed(before))
        const sql = yield* PgClient.PgClient
        const retained = yield* sql`SELECT * FROM valuations WHERE as_of <= ${before}::timestamptz`
        let freshAccountReads = 0
        const unexpected = Effect.die(new Error('unexpected broker read during midnight reconciliation'))
        const fresh: BrokerReadShape = {
          account: Effect.sync(() => {
            freshAccountReads += 1
            return current.account
          }),
          positions: Effect.succeed(current.positions),
          accountConfiguration: unexpected,
          assetBySymbol: () => unexpected,
          orders: () => Effect.succeed({ value: [], evidence: current.account.evidence }),
          fillActivities: () => Effect.succeed({ value: { items: [] }, evidence: current.account.evidence }),
          feeActivities: () => Effect.succeed({ value: { items: [] }, evidence: current.account.evidence }),
          orderById: () => unexpected,
          orderByClientId: () => unexpected,
          marketCalendar: () => unexpected,
        }
        const read: BrokerReadShape = {
          ...fresh,
          projection: {
            reconciliationSnapshot: Effect.succeed({ snapshot: previous, complete: Effect.void }),
            fresh,
            invalidate: Effect.void,
            submissionSnapshot: () => unexpected,
            withMutation: (effect) => effect,
          },
        }
        let clockReads = 0
        const outcome = yield* runOnce.pipe(
          Effect.provideService(BrokerRead, read),
          Effect.provideService(
            ReconciliationClock,
            Effect.sync(() => (clockReads++ === 0 ? boundary.firstCheckAt : after)),
          ),
          Effect.exit,
        )
        expect(freshAccountReads).toBe(boundary.freshReads)
        expect(yield* sql`SELECT * FROM valuations WHERE as_of <= ${before}::timestamptz`).toEqual(retained)
        expect(journalControl.postCount).toBe(0)
        if (!boundary.succeeds) {
          expect(Exit.isFailure(outcome)).toBe(true)
          if (Exit.isFailure(outcome))
            expect(Cause.squash(outcome.cause)).toMatchObject({
              _tag: 'ReconciliationError',
              failure: { _tag: 'Snapshot', reason: 'TradingDayChanged' },
            })
          const held = yield* authority.readAuthorityState
          expect(held.generationHash).toBe(initial.generationHash)
          expect(held.kill).toBe(KillState.Active)
          return
        }
        if (Exit.isFailure(outcome)) return yield* Effect.failCause(outcome.cause)
        const result = outcome.value
        expect(result.report.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(result.brokerState.account.observedAt).toBe(boundary.freshReads === 0 ? before : after)
        expect(result.riskContext).toMatchObject({
          tradingDate: boundary.tradingDate,
          dayStartEquityMicros: current.account.value.equityMicros,
          peakEquityMicros: previous.account.value.equityMicros,
          dailyTradedNotionalMicros: '0',
          unknownMutationCount: 0,
        })
        expect(yield* authority.readAuthorityState).toEqual(initial)
      }),
    )
  })

  test.each(['typed', 'defect', 'sql', 'interruption'] as const)(
    'retains the complete prepared broker cut after final verification %s failure',
    async (failure) => {
      const exit = await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          journalControl.verifyAccount =
            failure === 'typed'
              ? Effect.fail(
                  operationalError({ component: 'journal', operation: 'verify', message: 'verification failed' }),
                )
              : failure === 'defect'
                ? Effect.die('verification defect')
                : failure === 'sql'
                  ? sql`SELECT 1 / 0`.pipe(
                      Effect.as(true),
                      Effect.mapError((cause) =>
                        operationalError({
                          component: 'journal',
                          operation: 'verify',
                          message: 'verification query failed',
                          cause,
                        }),
                      ),
                    )
                  : Effect.interrupt
          return yield* Effect.exit(
            (yield* ReconciliationStore).reconcile(accountId, ingestReconciliationCut(true, false)),
          )
        }),
      )
      expect(Exit.isFailure(exit)).toBe(true)
      expect(journalControl.postCount).toBe(0)
      expect(await runtime.runPromise(committedPreparationCounts)).toEqual([[1, 1, 1, 1, 1, 0]])
    },
  )

  test('external final-verification interruption retains committed broker facts without holding WriterFence and permits retry', async () => {
    const exit = await runtime.runPromise(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        journalControl.verifyAccount = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
        const reconciliation = yield* ReconciliationStore
        const fence = yield* WriterFence
        const running = yield* reconciliation
          .reconcile(accountId, ingestReconciliationCut(true, false))
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(reached).pipe(Effect.raceFirst(Fiber.join(running)))
        // TX 1 already committed and released WriterFence before unlocked verifyAccount ran.
        expect(yield* committedPreparationCounts).toEqual([[1, 1, 1, 1, 1, 0]])
        yield* fence.check
        yield* Fiber.interrupt(running)
        return yield* Fiber.await(running)
      }),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.hasInterrupts(exit.cause)).toBe(true)
    expect(await runtime.runPromise(committedPreparationCounts)).toEqual([[1, 1, 1, 1, 1, 0]])
    delete journalControl.verifyAccount
    await runtime.runPromise(Effect.flatMap(WriterFence, (fence) => fence.check))
  })

  test('a failed discrepancy read in TX 4 rolls back finalization while retaining committed TX 1 preparation', async () => {
    let fenceFreeDuringVerify = false
    const failure = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        journalControl.verifyAccount = fence.check.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              fenceFreeDuringVerify = true
            }),
          ),
          Effect.as(true),
          Effect.mapError((cause) =>
            operationalError({ component: 'journal', operation: 'verify', message: 'fence held during verify', cause }),
          ),
        )
        const monitored = new Proxy(sql, {
          apply(target, receiver, argumentsList) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
            if (statement.compile()[0].includes('SELECT discrepancies')) return sql`SELECT 1 / 0`
            return statement
          },
        })
        const reconciliation = makeReconciliation(monitored, journal(journalControl), config, fence)
        return yield* Effect.flip(reconciliation.reconcile(accountId, ingestReconciliationCut(true, false)))
      }),
    )
    expect(failure).toMatchObject({ operation: 'reconcile', failure: 'query' })
    expect(fenceFreeDuringVerify).toBe(true)
    expect(await runtime.runPromise(committedPreparationCounts)).toEqual([[1, 1, 1, 1, 1, 0]])
  })

  test('a failed post-preparation eligibility query retains the complete prepared cut', async () => {
    let eligibilityReads = 0
    const exit = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const monitored = new Proxy(sql, {
          apply(target, receiver, argumentsList) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
            const query = statement.compile()[0]
            if (query.includes('AS pending') && query.includes('broker_fee_posting_acknowledgements')) {
              eligibilityReads += 1
              if (eligibilityReads === 2) return sql`SELECT 1 / 0`
            }
            return statement
          },
        })
        const reconciliation = makeReconciliation(monitored, journal(journalControl), config, yield* WriterFence)
        return yield* Effect.exit(reconciliation.reconcile(accountId, ingestReconciliationCut(true, false)))
      }),
    )
    expect(eligibilityReads).toBe(2)
    expect(Exit.isFailure(exit)).toBe(true)
    expect(await runtime.runPromise(committedPreparationCounts)).toEqual([[1, 1, 1, 1, 1, 0]])
    expect(journalControl.postCount).toBe(0)
  })

  test('posted but unacknowledged zero-transfer activity retains the recovery commit boundary', async () => {
    const { commits, tracer } = tracePostgresCommits()
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const reconciliation = yield* ReconciliationStore
        yield* fence.transaction(ingestReconciliationCut(false, false))
        const fee = {
          value: { accountId, activityId: 'zero-transfer-activity', date: '2026-08-28', netAmountMicros: '0' },
          evidence: { requestId: 'zero-fee-read', status: 200, contentHash: hash('zero-fee-read'), observedAt },
        }
        yield* fence.transaction(prepareFeeActivities(sql, accountId, [fee], config.tigerBeetle))
        const state = sql`SELECT posted_at, (SELECT count(*)::integer FROM broker_fee_posting_acknowledgements) AS acknowledgements
        FROM broker_fee_accounting WHERE account_id=${accountId} AND activity_id=${fee.value.activityId}`
        for (const posted of [false, true]) {
          if (posted)
            yield* sql`UPDATE broker_fee_accounting SET posted_at=clock_timestamp()
          WHERE account_id=${accountId} AND activity_id=${fee.value.activityId}`
          const before = yield* state
          const failure = yield* fence
            .transaction(postBrokerFeePlans(sql, journal(journalControl), accountId, config.tigerBeetle, 'verify-only'))
            .pipe(Effect.flip)
          expect(failure).toMatchObject({ failure: 'invariant' })
          expect(yield* state).toEqual(before)
          expect(journalControl.postCount).toBe(0)
        }
        commits.length = 0
        const ingest = ingestReconciliationCut(false, false).pipe(
          Effect.map((snapshot) => ({ ...snapshot, fees: [fee] })),
        )
        const recovered = yield* reconciliation.reconcile(accountId, ingest)
        expect(recovered.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(commits).toHaveLength(4)
        expect(journalControl.postCount).toBe(0)
        expect((yield* state)[0]?.['acknowledgements']).toBe(1)
        commits.length = 0
        yield* reconciliation.reconcile(accountId, ingest)
        expect(commits).toHaveLength(2)
      }).pipe(Effect.provideService(Tracer.Tracer, tracer)),
    )
  })

  test('retains two commits when ingestion requires posting', async () => {
    const { commits, tracer } = tracePostgresCommits()
    const result = await runtime.runPromise(
      Effect.flatMap(ReconciliationStore, (store) =>
        store.reconcile(accountId, ingestReconciliationCut(false, true)),
      ).pipe(Effect.provideService(Tracer.Tracer, tracer)),
    )
    expect(result.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
    expect(commits).toHaveLength(2)
    expect(result.snapshot).not.toHaveProperty('ledgerPostingRequired')
  })

  test.each([...overnightFees])(
    'overnight fees for $date wait for cash without certifying a cut or killing authority',
    async (scenario) => {
      let completed = 0
      const complete = Effect.sync(() => {
        completed++
      })
      const pass = (at: string, cash: string) =>
        runtime.runPromise(overnightFeePass(scenario, at, cash, complete).pipe(Effect.result))
      const grant = await runtime.runPromise(overnightGrant(config, scenario.prior))
      const baseline = Result.getOrThrow(await pass(scenario.prior, scenario.before))
      expect(baseline.report.reconciliation.status).toBe(ReconciliationStatus.Exact)
      const initial = await runtime.runPromise(grant.activate)
      expect(initial).toMatchObject({ effective: Authority.Execution, kill: KillState.Clear })
      const version = (result: typeof baseline) => ({
        reconciliationId: result.report.reconciliation.reconciliationId,
        reconciledAt: result.report.reconciliation.reconciledAt,
        authorityGenerationHash: initial.generationHash,
        authorityVersion: initial.version,
      })
      const verify = (result: typeof baseline) =>
        runtime.runPromise(
          Effect.flatMap(PgClient.PgClient, (sql) =>
            verifyBrokerStateVersion(sql, accountId, version(result), hash('submit'), false).pipe(Effect.result),
          ),
        )
      expect(Result.isSuccess(await verify(baseline))).toBe(true)
      const day = scenario.firstSeen.slice(0, 10)
      for (const at of [scenario.accountAt, `${day}T08:21:00.000Z`, `${day}T08:22:40.000Z`]) {
        const pending = await pass(at, scenario.before)
        expect(pending).toMatchObject({
          _tag: 'Failure',
          failure: {
            _tag: 'BrokerReadError',
            kind: 'OBSERVATION_PENDING',
            observationFailure: 'CASH_FEES_PENDING',
            retryable: true,
          },
        })
        expect(completed).toBe(1)
        expect(journalControl.postCount).toBe(2)
        expect(Result.isFailure(await verify(baseline))).toBe(true)
        await runtime.runPromise(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            expect(yield* (yield* AuthorityGenerationStore).readAuthorityState).toEqual(initial)
            expect(
              yield* sql`
                SELECT count(*)::int AS posted, sum(f.net_amount_micros)::text AS debits,
                  (SELECT count(*)::int FROM broker_fee_accruals) AS accruals,
                  (SELECT count(*)::int FROM reconciliations) AS reconciliations
                FROM broker_fee_accounting f JOIN broker_fee_posting_acknowledgements p
                  ON p.source_kind='ACTIVITY' AND p.source_id=f.activity_id AND p.account_id=f.account_id
                  AND p.ledger_plan_hash=f.ledger_plan_hash
                WHERE f.posted_at IS NOT NULL AND f.first_observed_at=${scenario.firstSeen}::timestamptz`,
            ).toEqual([
              {
                posted: 2,
                debits: (BigInt(scenario.after) - BigInt(scenario.before)).toString(),
                accruals: 0,
                reconciliations: 1,
              },
            ])
          }),
        )
        if (at === scenario.accountAt) {
          await runtime.dispose()
          runtime = makeRuntime(config, journalControl)
        }
      }
      const settled = Result.getOrThrow(await pass(`${day}T08:23:08.182Z`, scenario.after))
      expect(settled.report.reconciliation).toMatchObject({ status: ReconciliationStatus.Exact, discrepancies: [] })
      expect(settled.report.metrics.cashDifferenceMicros).toBe('0')
      expect(settled.brokerState.account).toMatchObject({
        cashMicros: scenario.after,
        buyingPowerMicros: scenario.after,
      })
      expect(completed).toBe(2)
      expect(Result.isSuccess(await verify(settled))).toBe(true)
      const reversal = Result.getOrThrow(await pass(`${day}T08:24:00.000Z`, scenario.before))
      expect(reversal.report.reconciliation).toMatchObject({
        status: ReconciliationStatus.Discrepancy,
        discrepancies: [{ kind: DiscrepancyKind.Cash, expected: scenario.after, observed: scenario.before }],
      })
      expect(journalControl.postCount).toBe(2)
      expect(completed).toBe(2)
      expect(
        await runtime.runPromise(Effect.flatMap(AuthorityGenerationStore, (store) => store.readAuthorityState)),
      ).toMatchObject({
        effective: Authority.Observe,
        kill: KillState.Active,
        version: initial.version + 1,
      })
    },
  )

  test('overnight fees fence PAPER activation even when the prior exact cut is still fresh', async () => {
    const scenario = overnightFees[0]
    await runtime.runPromise(
      Effect.gen(function* () {
        const grant = yield* overnightGrant(config, scenario.passAt)
        yield* overnightFeePass(scenario, scenario.prior, scenario.before)
        yield* overnightFeePass(scenario, '2026-12-11T07:53:20.000Z', scenario.before)
        expect(yield* overnightFeePass(scenario, scenario.accountAt, scenario.before).pipe(Effect.flip)).toMatchObject({
          observationFailure: 'CASH_FEES_PENDING',
        })
        expect(yield* grant.activate.pipe(Effect.flip)).toMatchObject({
          failure: 'invariant',
          message: 'capital grant generation requires the latest fresh exact account reconciliation',
        })
        expect(yield* (yield* AuthorityGenerationStore).readAuthorityState).toEqual(grant.observe)
      }),
    )
  })

  test.each([
    { drift: 1n, settled: false },
    { drift: -1n, settled: false },
    { drift: 10_000n, settled: false },
    { drift: -10_000n, settled: false },
    { drift: -40_000n, settled: false },
    { drift: 1n, settled: true },
    { drift: -1n, settled: true },
    { drift: 10_000n, settled: true },
    { drift: -10_000n, settled: true },
  ])('overnight fees never cover drift of $drift micros against settled=$settled cash', async ({ drift, settled }) => {
    const scenario = overnightFees[1]
    await runtime.runPromise(
      Effect.gen(function* () {
        const authority = yield* AuthorityGenerationStore
        const grant = yield* overnightGrant(config, scenario.prior)
        yield* overnightFeePass(scenario, scenario.prior, scenario.before)
        const initial = yield* grant.activate
        expect(initial.effective).toBe(Authority.Execution)
        expect(yield* overnightFeePass(scenario, scenario.accountAt, scenario.before).pipe(Effect.flip)).toMatchObject({
          observationFailure: 'CASH_FEES_PENDING',
        })
        const cash = (BigInt(settled ? scenario.after : scenario.before) + drift).toString()
        const { report } = yield* overnightFeePass(scenario, '2026-12-12T07:54:00.000Z', cash)
        expect(report.reconciliation).toMatchObject({
          status: ReconciliationStatus.Discrepancy,
          discrepancies: [{ kind: DiscrepancyKind.Cash, expected: scenario.after, observed: cash }],
        })
        expect(report.metrics.cashDifferenceMicros).toBe((BigInt(cash) - BigInt(scenario.after)).toString())
        const killed = yield* authority.readAuthorityState
        expect(killed).toMatchObject({
          effective: Authority.Observe,
          kill: KillState.Active,
          reason: `reconciliation discrepancy ${report.reconciliation.reconciliationId}`,
          version: initial.version + 1,
        })
        const recovered = yield* overnightFeePass(scenario, '2026-12-12T08:23:00.000Z', scenario.after)
        expect(recovered.report.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(yield* authority.readAuthorityState).toEqual(killed)
        expect(journalControl.postCount).toBe(2)
      }),
    )
  })

  test('overnight fees cannot mask a concurrent ledger mismatch', async () => {
    const scenario = overnightFees[0]
    await runtime.runPromise(
      Effect.gen(function* () {
        const authority = yield* AuthorityGenerationStore
        yield* authority.readOrInitializeObserveAuthority({
          generationHash: hash('overnight-ledger'),
          maximum: Authority.Observe,
        })
        yield* overnightFeePass(scenario, scenario.prior, scenario.before)
        journalControl.verifyAccount = Effect.succeed(false)
        const { report } = yield* overnightFeePass(scenario, scenario.accountAt, scenario.before)
        expect(report.reconciliation.status).toBe(ReconciliationStatus.Discrepancy)
        expect(report.reconciliation.discrepancies.map(({ kind }) => kind).sort()).toEqual([
          DiscrepancyKind.Accounting,
          DiscrepancyKind.Cash,
        ])
        journalControl.verifyAccount = Effect.succeed(true)
        const retry = yield* overnightFeePass(scenario, '2026-12-11T07:54:00.000Z', scenario.before)
        expect(retry.report.reconciliation).toMatchObject({
          status: ReconciliationStatus.Discrepancy,
          discrepancies: [{ kind: DiscrepancyKind.Cash, expected: scenario.after, observed: scenario.before }],
        })
        expect((yield* authority.readAuthorityState).kill).toBe(KillState.Active)
      }),
    )
  })

  test('commits fee preparation with its source cut before posting and recovers it before replaying ingestion', async () => {
    const { commits, tracer } = tracePostgresCommits()
    await runtime.runPromise(
      Effect.gen(function* () {
        const reconciliation = yield* ReconciliationStore
        const sql = yield* PgClient.PgClient
        const ingest = (at: string, cashMicros: string, fees: readonly Observed<FeeActivity>[]) => {
          const raw = flatAccountEvent()
          const account = { ...raw.account, observedAt: at, cashMicros, equityMicros: cashMicros }
          return retainBrokerCut(
            {
              ...raw,
              sourceEventId: `fee-cut:${at}`,
              contentHash: Result.getOrThrow(canonicalHashV1Result(account)),
              occurredAt: at,
              observedAt: at,
              account,
            },
            { ...positionSnapshot(hash(`fee-cut:${at}`), []), observedAt: at },
            { fees },
          ).pipe(Effect.map((cut) => ({ ...cut, ledgerPostingRequired: false })))
        }
        yield* reconciliation.reconcile(accountId, ingest(observedAt, '1000000000', []))
        expect(commits).toHaveLength(2)
        const at = '2026-08-28T14:32:00.000Z'
        const fee: Observed<FeeActivity> = {
          value: { accountId, activityId: 'co-committed-fee', date: '2026-08-28', netAmountMicros: '-10000' },
          evidence: { requestId: 'fee-read', status: 200, contentHash: hash('fee-read'), observedAt: at },
        }
        // A separately reserved connection cannot see uncommitted preparation on the writer connection.
        journalControl.beforePost = Effect.scoped(
          Effect.gen(function* () {
            const observer = yield* sql.reserve
            const rows = yield* observer.executeValues(
              `SELECT EXISTS (
              SELECT 1 FROM broker_fee_accounting f
              JOIN account_snapshots a ON a.account_id=f.account_id AND a.cash_micros=999990000
              JOIN account_cash_reporting r ON r.account_event_id=a.event_id
              WHERE f.activity_id='co-committed-fee' AND f.xmin=a.xmin AND a.xmin=r.xmin
            )`,
              [],
            )
            expect(rows).toEqual([[true]])
          }),
        ).pipe(
          Effect.mapError((cause) =>
            operationalError({
              component: 'journal',
              operation: 'post',
              message: 'independent commit witness failed',
              cause,
            }),
          ),
        )
        journalControl.failPosts = true
        commits.length = 0
        const failed = yield* Effect.flip(reconciliation.reconcile(accountId, ingest(at, '999990000', [fee])))
        expect(failed).toMatchObject({ failure: 'ledger' })
        expect(journalControl.postCount).toBe(1)
        expect(commits).toHaveLength(1)
        const [prepared] = yield* sql<{ pending: number; reconciliations: number }>`SELECT
          (SELECT count(*)::integer FROM broker_fee_accounting WHERE posted_at IS NULL) AS pending,
          (SELECT count(*)::integer FROM reconciliations) AS reconciliations`
        expect(prepared).toEqual({ pending: 1, reconciliations: 1 })

        journalControl.failPosts = false
        commits.length = 0
        const recovered = yield* reconciliation.reconcile(
          accountId,
          Effect.sync(() => expect(journalControl.postCount).toBe(2)).pipe(
            Effect.andThen(ingest(at, '999990000', [fee])),
          ),
        )
        expect(recovered.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(commits).toHaveLength(4)
        commits.length = 0
        const replay = yield* reconciliation.reconcile(accountId, ingest(at, '999990000', [fee]))
        expect(commits).toHaveLength(2)
        expect(replay.persisted).toEqual(recovered.persisted)
        expect(journalControl.postCount).toBe(2)
        const [counts] = yield* sql<{ accounts: number; fees: number; acknowledgements: number }>`SELECT
          (SELECT count(*)::integer FROM account_snapshots) AS accounts,
          (SELECT count(*)::integer FROM broker_fee_accounting) AS fees,
          (SELECT count(*)::integer FROM broker_fee_posting_acknowledgements) AS acknowledgements`
        expect(counts).toEqual({ accounts: 2, fees: 1, acknowledgements: 1 })
      }).pipe(Effect.provideService(Tracer.Tracer, tracer)),
    )
  })

  test('reuses the writer transaction for snapshot persistence and completed accounting verification', async () => {
    const fill = fillEvent('transaction-fill', OrderSide.Buy, '3000000000', '100000000')
    const sourceHash = hash('transaction-positions')
    const positions = [positionEvent(sourceHash, 'NVDA', '3000000000', '300000000')]
    const spanEvents: string[] = []
    const commits: string[] = []
    const tracer = Tracer.make({
      span(options) {
        if (options.name === 'bayn.postgres.commit') commits.push(options.name)
        const span = new Tracer.NativeSpan(options)
        const event = span.event.bind(span)
        span.event = (name, time, attributes) => {
          spanEvents.push(name)
          event(name, time, attributes)
        }
        return span
      },
    })
    await runtime.runPromise(
      Effect.gen(function* () {
        const authority = yield* AuthorityGenerationStore
        if (authority.readOrInitializeObserveAuthority === undefined) throw new Error('Missing authority initializer')
        yield* authority.readOrInitializeObserveAuthority({
          generationHash: hash('transaction-generation'),
          maximum: Authority.Observe,
        })
        const events = yield* BrokerEventStore
        const accounting = yield* FillAccountingStore
        const valuations = yield* ValuationStore
        const reconciliation = yield* ReconciliationStore
        const fence = yield* WriterFence
        const opening = flatAccountEvent()
        const openingAt = '2026-08-28T14:00:00.000Z'
        const openingAccount = { ...opening.account, observedAt: openingAt }
        yield* events.ingest({
          ...opening,
          account: openingAccount,
          contentHash: Result.getOrThrow(canonicalHashV1Result(openingAccount)),
          observedAt: openingAt,
          occurredAt: openingAt,
        })
        yield* accounting.accountMany([fill])
        const material = yield* fence
          .transaction(
            Effect.gen(function* () {
              const originalAccount = accountEvent()
              const account = {
                ...originalAccount,
                account: { ...originalAccount.account, cashMicros: '699999900', equityMicros: '999999900' },
              }
              const accountReceipt = yield* events.ingest(account)
              yield* reconciliation.retainCashReporting({
                account: account.account,
                accountEventId: accountReceipt.eventId,
                cashReportingQuantumMicros: '1',
              })
              const snapshot = yield* events.ingestPositions(positionSnapshot(sourceHash, positions))
              const completed = yield* events.completeHistory([fill])
              expect(completed.has(fill.sourceEventId)).toBeTrue()
              yield* readAccountingHistory(
                yield* PgClient.PgClient,
                accountId,
                [fill].map((event) => event.fill),
                makeAccountingHistoryVerifier(config.tigerBeetle.ledger),
              )
              const valuation = yield* valuations.value({
                accountEventId: accountReceipt.eventId,
                positionSnapshotId: snapshot.snapshotId,
              })
              return {
                account: account.account,
                positions: positions.map((event) => event.position),
                positionsObservedAt: observedAt,
                orders: [],
                ordersObservedAt: observedAt,
                fills: [fill.fill],
                fees: [],
                cashReportingQuantumMicros: '1' as const,
                positionSnapshotId: snapshot.snapshotId,
                accountEventId: accountReceipt.eventId,
                valuation,
                reconciledAt: '2026-08-28T14:32:00.000Z',
              }
            }),
          )
          .pipe(Effect.provideService(Tracer.Tracer, tracer))
        commits.length = 0
        const reconciled = yield* reconciliation
          .reconcile(accountId, Effect.succeed({ ...material, ledgerPostingRequired: false }))
          .pipe(
            Effect.map((result) => result.persisted),
            Effect.provideService(Tracer.Tracer, tracer),
          )
        expect(reconciled.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(commits).toHaveLength(2)
        const sql = yield* PgClient.PgClient
        const [reporting] = yield* sql<{ same_transaction: boolean }>`
          SELECT a.xmin=r.xmin AS same_transaction FROM account_snapshots a
          JOIN account_cash_reporting r ON r.account_event_id=a.event_id WHERE a.event_id=${material.accountEventId}`
        expect(reporting?.same_transaction).toBe(true)
        yield* reconciliation.retainCashReporting(material)
        for (const changed of [
          { ...material, cashReportingQuantumMicros: '10000' as const },
          { ...material, account: { ...material.account, accountId: 'foreign-account' } },
          { ...material, account: { ...material.account, cashMicros: '1' } },
          { ...material, account: { ...material.account, observedAt: '2026-08-28T14:30:00.000Z' } },
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(reconciliation.retainCashReporting(changed)))).toBe(true)
        }
        yield* reconciliation.retainCashReporting(material)
      }),
    )
    expect(spanEvents.filter((name) => name === 'db.transaction.savepoint')).toHaveLength(0)
  })

  for (const failure of ['typed', 'defect', 'interruption'] as const) {
    test(`rolls back co-committed reconciliation preparation after ${failure} failure`, async () => {
      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const events = yield* BrokerEventStore
          const valuations = yield* ValuationStore
          const reconciliation = yield* ReconciliationStore
          const exit = yield* reconciliation
            .reconcile(
              accountId,
              Effect.gen(function* () {
                const accountReceipt = yield* events.ingest(flatAccountEvent())
                yield* reconciliation.retainCashReporting({
                  account: flatAccountEvent().account,
                  accountEventId: accountReceipt.eventId,
                  cashReportingQuantumMicros: '1',
                })
                const snapshot = yield* events.ingestPositions(positionSnapshot(hash('rollback-positions'), []))
                yield* valuations.value({
                  accountEventId: accountReceipt.eventId,
                  positionSnapshotId: snapshot.snapshotId,
                })
                return yield* failure === 'typed'
                  ? Effect.fail('injected failure')
                  : failure === 'defect'
                    ? Effect.die('injected defect')
                    : Effect.interrupt
              }),
            )
            .pipe(Effect.exit)
          const sql = yield* PgClient.PgClient
          const [counts] = yield* sql<{
            events: number
            snapshots: number
            valuations: number
            reporting: number
          }>`SELECT (SELECT count(*)::integer FROM broker_events) AS events, (SELECT count(*)::integer FROM position_snapshots) AS snapshots, (SELECT count(*)::integer FROM valuations) AS valuations, (SELECT count(*)::integer FROM account_cash_reporting) AS reporting`
          const recovered = yield* events.ingest(flatAccountEvent())
          return { exit, counts, recovered }
        }),
      )
      expect(Exit.isFailure(result.exit)).toBeTrue()
      expect(result.counts).toEqual({ events: 0, snapshots: 0, valuations: 0, reporting: 0 })
      expect(result.recovered.deduplicated).toBeFalse()
    })
  }

  test('persists exact broker cost basis and rejects new cost-less position writes', async () => {
    const sourceHash = hash('position-cost-basis-v2')
    const legacy = positionEvent(sourceHash, 'NVDA', '3000000000', '303000000')
    const position = {
      ...legacy.position,
      schemaVersion: 'bayn.position.v2' as const,
      averageEntryPriceMicros: '100333333',
      costBasisMicros: '301000000',
    }
    const current: PositionEventInput = {
      ...legacy,
      position,
      contentHash: Result.getOrThrow(canonicalHashV1Result({ sourceHash, position })),
    }
    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const events = yield* BrokerEventStore
        const receipt = yield* events.ingestPositions(positionSnapshot(sourceHash, [current]))
        const replay = yield* events.ingestPositions(positionSnapshot(sourceHash, [current]))
        const sql = yield* PgClient.PgClient
        const rows = yield* sql<{ schema_version: string; cost_basis_micros: string; content_hash: string }>`
        SELECT p.schema_version, p.cost_basis_micros::text, e.content_hash
        FROM positions p JOIN broker_events e ON e.event_id = p.event_id
        WHERE p.snapshot_id = ${receipt.snapshotId}
      `
        for (const schema of ['bayn.paper-position.v1', 'bayn.position.v2']) {
          const rejected = yield* sql`
            INSERT INTO positions (event_id, account_id, schema_version, symbol, quantity_atoms,
              average_entry_price_micros, market_price_micros, market_value_micros,
              unrealized_pnl_micros, snapshot_id, cost_basis_micros)
            SELECT ${hash(schema)}, account_id, ${schema}, symbol, quantity_atoms,
              average_entry_price_micros, market_price_micros, market_value_micros,
              unrealized_pnl_micros, snapshot_id, NULL
            FROM positions WHERE snapshot_id = ${receipt.snapshotId}
          `.pipe(Effect.exit)
          expect(Exit.isFailure(rejected)).toBe(true)
          if (Exit.isFailure(rejected)) expect(Cause.pretty(rejected.cause)).toContain('positions_schema_version_check')
        }
        return { receipt, replay, rows }
      }),
    )
    expect(result.replay.snapshotId).toBe(result.receipt.snapshotId)
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]).toMatchObject({
      schema_version: 'bayn.position.v2',
      cost_basis_micros: '301000000',
      content_hash: current.contentHash,
    })
  })

  test('resumes a prepared fill after a ledger failure without duplicating durable accounting', async () => {
    const fill = fillEvent('fill-buy-1', OrderSide.Buy, '3000000000', '100000000')
    journalControl.failPosts = true
    const failed = await runtime.runPromise(
      Effect.flatMap(FillAccountingStore, (store) => store.accountMany([fill])).pipe(Effect.flip),
    )

    journalControl.failPosts = false
    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const accounting = yield* FillAccountingStore
        const [recovered] = yield* accounting.accountMany([fill])
        const [replay] = yield* accounting.accountMany([fill])
        const sql = yield* PgClient.PgClient
        const [counts] = yield* sql<{ events: number; receipts: number; transactions: number }>`
          SELECT
            (SELECT count(*)::integer FROM broker_events) AS events,
            (SELECT count(*)::integer FROM accounting_transactions) AS transactions,
            (SELECT count(*)::integer FROM accounting_receipts) AS receipts
        `
        return { recovered, replay, counts }
      }),
    )

    expect(failed).toMatchObject({ operation: 'account', failure: 'ledger' })
    expect(result.replay).toEqual(result.recovered)
    expect(result.counts).toEqual({ events: 1, transactions: 1, receipts: 1 })
    expect(journalControl.postCount).toBe(3)
  })

  test.each([
    { priceMicros: '100004900', rounding: '4900' },
    { priceMicros: '100005100', rounding: '-4900' },
  ])(
    'cash settlement recovers its $rounding posting without rewriting the precise fill',
    async ({ priceMicros, rounding }) => {
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const events = yield* BrokerEventStore
          const accounting = yield* FillAccountingStore
          const base = fillEvent('rounded-crypto-buy', OrderSide.Buy, '1000000000', priceMicros)
          const fill = { ...base.fill, symbol: 'BTC/USD', feeMicros: '0' }
          yield* accounting.accountMany([
            { ...base, fill, contentHash: Result.getOrThrow(canonicalHashV1Result(fill)) },
          ])
          const original =
            yield* sql`SELECT transaction_id,content_hash,cash_delta_micros::text AS cash_delta_micros,ledger_plan_hash
        FROM accounting_transactions`
          expect(original[0]?.['cash_delta_micros']).toBe((-BigInt(priceMicros)).toString())
          const account = flatAccountEvent()
          const receipt = yield* events.ingest(account)
          const positions = yield* events.ingestPositions(positionSnapshot(hash('rounded-crypto-flat'), []))
          const valuation = yield* (yield* ValuationStore).value({
            accountEventId: receipt.eventId,
            positionSnapshotId: positions.snapshotId,
          })
          const snapshot: BrokerSnapshot = {
            account: account.account,
            accountEventId: receipt.eventId,
            cashReportingQuantumMicros: '10000',
            positions: [],
            positionsObservedAt: observedAt,
            positionSnapshotId: positions.snapshotId,
            orders: [],
            ordersObservedAt: observedAt,
            fills: [fill],
            fees: [],
            valuation,
            reconciledAt: observedAt,
          }
          yield* retainAccountCashReporting(sql, snapshot)
          yield* sql.withTransaction(prepareCashSettlements(sql, snapshot, config.tigerBeetle))
          yield* sql.withTransaction(prepareCashSettlements(sql, snapshot, config.tigerBeetle))
          const prepared = yield* readCashSettlements(sql, accountId)
          expect(prepared).toHaveLength(1)
          expect(prepared[0]).toMatchObject({ rounding_delta_micros: rounding, posted: false })
          const beforeVerifyOnly = journalControl.postCount
          expect(
            yield* postCashSettlements(sql, journal(journalControl), accountId, config.tigerBeetle, 'verify-only').pipe(
              Effect.flip,
            ),
          ).toMatchObject({ failure: 'invariant' })
          expect(yield* readCashSettlements(sql, accountId)).toEqual(prepared)
          expect(journalControl.postCount).toBe(beforeVerifyOnly)
          journalControl.failPosts = true
          const failed = yield* postCashSettlements(sql, journal(journalControl), accountId, config.tigerBeetle).pipe(
            Effect.flip,
          )
          expect(failed).toMatchObject({ failure: 'ledger', cause: { message: 'injected TigerBeetle failure' } })
          expect(yield* readCashSettlements(sql, accountId)).toEqual(prepared)
          journalControl.failPosts = false
          const completedPlans: LedgerPlan[] = []
          const controlledJournal = {
            ...journal(journalControl),
            post: (plan: LedgerPlan) =>
              journal(journalControl)
                .post(plan)
                .pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      completedPlans.push(plan)
                    }),
                  ),
                ),
          }
          const interrupted = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* postCashSettlements(sql, controlledJournal, accountId, config.tigerBeetle)
                return yield* Effect.fail('database acknowledgement rolled back after ledger posting')
              }),
            )
            .pipe(Effect.result)
          expect(Result.isFailure(interrupted)).toBe(true)
          expect(yield* readCashSettlements(sql, accountId)).toEqual(prepared)
          const recovered = yield* postCashSettlements(sql, controlledJournal, accountId, config.tigerBeetle)
          const replay = yield* postCashSettlements(sql, controlledJournal, accountId, config.tigerBeetle)
          expect(replay).toEqual(recovered)
          expect(recovered.cashDeltaMicros).toBe(rounding)
          expect(journalControl.postCount).toBe(4)
          expect(completedPlans).toHaveLength(2)
          expect(completedPlans[1]).toEqual(completedPlans[0])
          expect(
            yield* sql`SELECT transaction_id,content_hash,cash_delta_micros::text AS cash_delta_micros,ledger_plan_hash
        FROM accounting_transactions`,
          ).toEqual(original)
          const immutable = yield* sql
            .withTransaction(sql`UPDATE broker_cash_settlements SET rounding_delta_micros=1`)
            .pipe(Effect.result)
          expect(Result.isFailure(immutable)).toBe(true)
          const deleted = yield* sql.withTransaction(sql`DELETE FROM broker_cash_settlements`).pipe(Effect.result)
          expect(Result.isFailure(deleted)).toBe(true)
          const reposted = yield* sql
            .withTransaction(sql`UPDATE broker_cash_settlements SET posted_at=clock_timestamp()`)
            .pipe(Effect.result)
          expect(Result.isFailure(reposted)).toBe(true)
        }),
      )
    },
  )

  test('cash settlement keeps a database failure in the query error channel', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const result = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`DROP TABLE broker_cash_settlements`
              yield* readCashSettlements(sql, accountId)
            }),
          )
          .pipe(Effect.flip)
        expect(result).toMatchObject({ failure: 'query', cause: { _tag: 'SqlError' } })
      }),
    )
  })

  test('batches completed broker history while retaining conflicts and incomplete fill recovery', async () => {
    const observedOrder = orderEvent()
    const accountedFill = fillEvent('fill-accounted', OrderSide.Buy, '3000000000', '100000000')
    const preparedFill = fillEvent('fill-pending', OrderSide.Buy, '1000000000', '101000000')
    const unaccountedFill = fillEvent('fill-unaccounted', OrderSide.Buy, '1000000000', '101000000')
    const newOrder = {
      ...observedOrder,
      sourceEventId: 'order:order-1:2026-08-28T14:31:00.000000000Z',
      sourceTimestamp: '2026-08-28T14:31:00.000000000Z',
    }

    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const events = yield* BrokerEventStore
        const accounting = yield* FillAccountingStore
        yield* events.ingest(observedOrder)
        yield* accounting.accountMany([accountedFill])
        yield* events.ingest(unaccountedFill)
        journalControl.failPosts = true
        const postingFailure = yield* accounting.accountMany([preparedFill]).pipe(Effect.flip)
        journalControl.failPosts = false

        const history = [observedOrder, accountedFill, preparedFill, unaccountedFill, newOrder]
        const completed = yield* events.completeHistory(history)
        yield* readAccountingHistory(
          yield* PgClient.PgClient,
          accountId,
          [accountedFill].map((event) => event.fill),
          makeAccountingHistoryVerifier(config.tigerBeetle.ledger),
        )
        const accountingMismatch = yield* readAccountingHistory(
          yield* PgClient.PgClient,
          accountId,
          [{ ...accountedFill.fill, quantityAtoms: '2000000000' }],
          makeAccountingHistoryVerifier(config.tigerBeetle.ledger),
        ).pipe(Effect.flip)
        yield* accounting.accountMany([preparedFill])
        const completedAfterRecovery = yield* events.completeHistory(history)
        yield* readAccountingHistory(
          yield* PgClient.PgClient,
          accountId,
          [accountedFill, preparedFill].map((event) => event.fill),
          makeAccountingHistoryVerifier(config.tigerBeetle.ledger),
        )
        const conflict = yield* events
          .completeHistory([{ ...observedOrder, contentHash: hash('changed-order-content') }])
          .pipe(Effect.flip)
        return { completed, completedAfterRecovery, postingFailure, accountingMismatch, conflict }
      }),
    )

    expect([...result.completed].sort()).toEqual([accountedFill.sourceEventId, observedOrder.sourceEventId])
    expect([...result.completedAfterRecovery].sort()).toEqual([
      accountedFill.sourceEventId,
      preparedFill.sourceEventId,
      observedOrder.sourceEventId,
    ])
    expect(result.postingFailure).toMatchObject({ operation: 'account', failure: 'ledger' })
    expect(result.accountingMismatch).toMatchObject({ operation: 'reconcile', failure: 'invariant' })
    expect(result.conflict).toMatchObject({ operation: 'ingest', failure: 'conflict' })
  })

  test('one accounting history verification reads inventory fee sources once', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const accounting = yield* FillAccountingStore
        yield* (yield* BrokerEventStore).ingest(flatAccountEvent())
        const inputs = Array.from({ length: 8 }, (_, index) => {
          const event = fillEvent(`completed-history-${index}`, OrderSide.Buy, '1000000000', '100000000')
          const fill = { ...event.fill, symbol: 'SOL/USD', feeMicros: '0' }
          return { ...event, fill, contentHash: Result.getOrThrow(canonicalHashV1Result(fill)) }
        })
        yield* accounting.accountMany(inputs)
        const lookups: Statement<Record<string, unknown>>[] = []
        const monitored = new Proxy(sql, {
          apply(target, receiver, argumentsList) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
            if (statement.compile()[0].includes('AS prior_quantity_atoms')) lookups.push(statement)
            return statement
          },
        })
        yield* readAccountingHistory(
          monitored,
          accountId,
          inputs.map((event) => event.fill),
          makeAccountingHistoryVerifier(config.tigerBeetle.ledger),
        )
        expect(lookups).toHaveLength(1)
        const lookup = lookups[0]
        if (lookup === undefined) throw new Error('Completed accounting verification did not issue a query')
        const [query, parameters] = lookup.compile()
        const explanation = yield* sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, parameters)
        const plans = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ 'QUERY PLAN': Schema.Array(Schema.Struct({ Plan: Schema.Unknown })) })),
        )(explanation)
        const feeSourceReads = (node: unknown): number => {
          if (node === null || typeof node !== 'object') return 0
          const reads =
            'Relation Name' in node &&
            node['Relation Name'] === 'broker_fee_accounting' &&
            'Actual Loops' in node &&
            typeof node['Actual Loops'] === 'number'
              ? node['Actual Loops']
              : 0
          return (
            reads +
            ('Plans' in node && Array.isArray(node.Plans)
              ? node.Plans.reduce((sum: number, child: unknown) => sum + feeSourceReads(child), 0)
              : 0)
          )
        }
        expect(feeSourceReads(plans[0]?.['QUERY PLAN'][0]?.Plan)).toBe(1)
        expect(journalControl.postCount).toBe(inputs.length)
      }),
    )
  })

  test('accounting history preserves coincident coin fees and their exact posting and time bounds', async () => {
    const feeAt = '2026-08-28T14:31:00.000Z'
    const cryptoFill = (id: string, side: OrderSide, quantityAtoms: string, priceMicros: string, at: string) => {
      const event = fillEvent(id, side, quantityAtoms, priceMicros)
      const fill = { ...event.fill, symbol: 'SOL/USD', feeMicros: '0', occurredAt: at }
      const timestamp = Result.getOrThrow(sourceTimestamp(at))
      return {
        ...event,
        fill,
        occurredAt: at,
        observedAt: '2026-08-28T14:31:01.000Z',
        sourceTimestamp: timestamp,
        contentHash: Result.getOrThrow(canonicalHashV1Result({ fill, timestamp })),
      }
    }
    const buy = cryptoFill('coin-fee-buy', OrderSide.Buy, '3000000000', '100000000', occurredAt)
    const sell = cryptoFill('coin-fee-sell', OrderSide.Sell, '2000000000', '110000000', feeAt)
    const singleConnRuntime = ManagedRuntime.make(
      ExecutionStoreLive(config).pipe(
        Layer.provideMerge(WriterFenceLive),
        Layer.provideMerge(Layer.succeed(Journal, journal(journalControl))),
        Layer.provideMerge(PostgresClientLive(config, { maxConnections: 1, applicationName: 'bayn-coin-fee-test' })),
        Layer.provide(NodeServices.layer),
      ),
    )
    try {
      await singleConnRuntime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const accounting = yield* FillAccountingStore
          yield* (yield* BrokerEventStore).ingest(flatAccountEvent())
          yield* sql`CREATE TEMP TABLE broker_inventory_debits (
            account_id text, symbol text, quantity_atoms numeric, cost_basis_micros numeric,
            effective_at timestamptz, posted boolean
          )`
          yield* sql`INSERT INTO broker_inventory_debits VALUES
            (${accountId}, 'SOL/USD', 1000000, 100001, ${feeAt}, true),
            (${accountId}, 'SOL/USD', 2000000, 200003, ${feeAt}, true),
            (${accountId}, 'SOL/USD', 5000000000, 500000000, '2026-08-28T14:31:00.000001Z', true),
            (${accountId}, 'SOL/USD', 5000000000, 500000000, ${feeAt}, false),
            (${accountId}, 'ETH/USD', 5000000000, 500000000, ${feeAt}, true),
            ('foreign-account', 'SOL/USD', 5000000000, 500000000, ${feeAt}, true)`
          try {
            yield* accounting.accountMany([buy, sell])
            const observedFills = [buy.fill, sell.fill]
            const verify = makeAccountingHistoryVerifier(config.tigerBeetle.ledger)
            const history = yield* readAccountingHistory(sql, accountId, observedFills, verify)
            expect(history).toHaveLength(2)
            const unchanged = yield* readAccountingHistory(sql, accountId, observedFills, verify)
            expect(unchanged[1]).toBe(history[1])
            expect(history[1]?.transaction).toMatchObject({
              costBasisMicros: '199999997',
              realizedPnlMicros: '20000003',
            })
            yield* sql`UPDATE pg_temp.broker_inventory_debits
              SET cost_basis_micros = cost_basis_micros + 100
              WHERE quantity_atoms = 1000000`
            const changed = yield* readAccountingHistory(sql, accountId, observedFills, verify).pipe(Effect.flip)
            expect(changed).toMatchObject({ operation: 'reconcile', failure: 'invariant' })
          } finally {
            yield* sql`DROP TABLE IF EXISTS pg_temp.broker_inventory_debits`
          }
        }),
      )
    } finally {
      await singleConnRuntime.dispose()
    }
  })

  test('opening cash and fee baselines avoid scanning account history', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const authority = yield* AuthorityGenerationStore
        const events = yield* BrokerEventStore
        const valuations = yield* ValuationStore
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        if (authority.readOrInitializeObserveAuthority === undefined)
          throw new Error('Missing native authority initializer')
        yield* authority.readOrInitializeObserveAuthority({
          generationHash: hash('opening-history-generation'),
          maximum: Authority.Observe,
        })
        const account = flatAccountEvent()
        const accountReceipt = yield* events.ingest(account)
        const positionsReceipt = yield* events.ingestPositions(positionSnapshot(hash('opening-empty-positions'), []))
        const valuation = yield* valuations.value({
          accountEventId: accountReceipt.eventId,
          positionSnapshotId: positionsReceipt.snapshotId,
        })
        yield* fence.transaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE broker_events (LIKE public.broker_events INCLUDING ALL) ON COMMIT DROP`
            yield* sql`CREATE TRIGGER broker_event_projection_hash BEFORE INSERT ON pg_temp.broker_events FOR EACH ROW EXECUTE FUNCTION initialize_broker_event_projection_hash()`
            yield* sql`CREATE TEMP TABLE account_snapshots (LIKE public.account_snapshots INCLUDING ALL) ON COMMIT DROP`
            // Bound each trigger-heavy insert while keeping the full history for the query plans below.
            const batchSize = 2_048
            for (let start = 0; start < 16_384; start += batchSize) {
              yield* sql`INSERT INTO broker_events
                (event_id, schema_version, content_hash, event_kind, broker, account_id, source_event_id,
                  source_sequence, occurred_at, observed_at)
                SELECT md5(n::text) || md5('event-' || n::text), 'bayn.paper-broker-event.v1',
                  md5(n::text) || md5('content-' || n::text), CASE WHEN n = 0 THEN 'ORDER' ELSE 'ACCOUNT' END,
                  'ALPACA', CASE WHEN n < 8192 THEN ${accountId} ELSE 'foreign-account' END,
                  'history-' || n, n, '2026-08-27T14:30:59.000Z'::timestamptz,
                  CASE WHEN n < 2 OR n >= 8192 THEN '2026-08-29T14:31:00.000Z'::timestamptz
                    WHEN n = 2 THEN ${observedAt}::timestamptz
                    ELSE '2026-08-27T14:31:00.000Z'::timestamptz END
                FROM generate_series(${start}::integer, ${start + batchSize - 1}::integer) AS n`
            }
            yield* sql`INSERT INTO account_snapshots
              (event_id, account_id, schema_version, status, currency, cash_micros, equity_micros, buying_power_micros)
              SELECT event_id, account_id, 'bayn.paper-account-snapshot.v2', 'ACTIVE', 'USD',
                CASE WHEN source_sequence = 2 THEN 1000000000 ELSE 999000000 END,
                CASE WHEN source_sequence = 2 THEN 1000000000 ELSE 999000000 END, 2000000000
              FROM broker_events WHERE event_kind = 'ACCOUNT' AND source_sequence <> 1`
            yield* sql`ANALYZE broker_events`
            yield* sql`ANALYZE account_snapshots`
            const lookups: Statement<Record<string, unknown>>[] = []
            const monitored = new Proxy(sql, {
              apply(target, receiver, argumentsList) {
                const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
                const query = statement.compile()[0]
                if (query.includes('FROM account_snapshots') && query.includes('source_sequence'))
                  lookups.push(statement)
                return statement
              },
            })
            const fee = {
              value: { accountId, activityId: 'opening-fee', date: '2026-08-28', netAmountMicros: '0' },
              evidence: { requestId: 'opening-fee-request', status: 200, contentHash: hash('opening-fee'), observedAt },
            }
            yield* prepareFeeActivities(monitored, accountId, [fee], config.tigerBeetle)
            yield* prepareObservedCashFees(
              monitored,
              {
                account: account.account,
                accountEventId: accountReceipt.eventId,
                cashReportingQuantumMicros: '1',
                positions: [],
                positionSnapshotId: positionsReceipt.snapshotId,
                positionsObservedAt: observedAt,
                orders: [],
                ordersObservedAt: observedAt,
                fills: [],
                fees: [fee],
                valuation,
                reconciledAt: observedAt,
              },
              config.tigerBeetle,
            )
            const opening = yield* readOpeningCash(monitored, accountId)
            expect(opening).toEqual({ cash_micros: '1000000000', observed_at: observedAt })
            expect(lookups).toHaveLength(3)
            for (const lookup of lookups) {
              const [query, parameters] = lookup.compile()
              const explanation = yield* sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, parameters)
              const plans = yield* Schema.decodeUnknownEffect(
                Schema.Array(
                  Schema.Struct({
                    'QUERY PLAN': Schema.Array(Schema.Struct({ Plan: Schema.Record(Schema.String, Schema.Unknown) })),
                  }),
                ),
              )(explanation)
              const root = plans[0]?.['QUERY PLAN'][0]?.Plan
              if (root === undefined) throw new Error('PostgreSQL did not return the opening query plan')
              const touchedBlocks = [
                'Shared Hit Blocks',
                'Shared Read Blocks',
                'Local Hit Blocks',
                'Local Read Blocks',
              ].reduce((sum, key) => sum + Number(root[key] ?? 0), 0)
              expect(touchedBlocks).toBeLessThan(32)
            }
            const prebaseline = { ...fee, value: { ...fee.value, date: '2026-08-27' } }
            expect(
              yield* prepareFeeActivities(sql, accountId, [prebaseline], config.tigerBeetle).pipe(Effect.flip),
            ).toMatchObject({ failure: 'invariant', message: expect.stringContaining('predates') })
          }),
        )
      }),
    )
    expect(journalControl.postCount).toBe(0)
  })

  test('coin fees survive a ledger retry and a fractional close without changing cash or replaying inventory', async () => {
    const buyBase = fillEvent('crypto-buy', OrderSide.Buy, '1000000000', '100000000')
    const buyFill = { ...buyBase.fill, symbol: 'SOL/USD', feeMicros: '0' }
    const buy = { ...buyBase, fill: buyFill, contentHash: Result.getOrThrow(canonicalHashV1Result(buyFill)) }
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* (yield* BrokerEventStore).ingest(flatAccountEvent())
        yield* (yield* FillAccountingStore).accountMany([buy])
      }),
    )
    const fees = ['coin-fee-1', 'coin-fee-2'].map((activityId) => ({
      value: {
        accountId,
        activityId,
        date: '2026-08-28',
        netAmountMicros: '0',
        coinDebit: { symbol: 'SOL/USD', quantityAtoms: '2000000', priceAtoms: '100000000000' },
      },
      evidence: { requestId: 'coin-fees', status: 200, contentHash: hash('coin-fees'), observedAt },
    }))
    const post = (items: typeof fees) =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        yield* fence.transaction(prepareFeeActivities(sql, accountId, items, config.tigerBeetle))
        return yield* fence.transaction(postBrokerFeePlans(sql, journal(journalControl), accountId, config.tigerBeetle))
      })
    journalControl.failPosts = true
    expect(await runtime.runPromise(post(fees).pipe(Effect.flip))).toMatchObject({ failure: 'ledger' })
    journalControl.failPosts = false
    const posted = await runtime.runPromise(post(fees))
    const posts = journalControl.postCount
    expect(await runtime.runPromise(post(fees))).toEqual(posted)
    expect(journalControl.postCount).toBe(posts)
    expect(posted.plans.flatMap((plan) => plan.transfers).map((transfer) => transfer.amount)).toEqual([
      200000n,
      200000n,
    ])
    const secondBuyAt = '2026-08-28T14:31:01.000Z'
    const secondBase = fillEvent('crypto-buy-2', OrderSide.Buy, '1000000000', '200000000')
    const secondFill = { ...secondBase.fill, symbol: 'SOL/USD', feeMicros: '0', occurredAt: secondBuyAt }
    const secondBuy = {
      ...secondBase,
      fill: secondFill,
      contentHash: Result.getOrThrow(canonicalHashV1Result(secondFill)),
      occurredAt: secondBuyAt,
      observedAt: secondBuyAt,
      sourceTimestamp: Result.getOrThrow(sourceTimestamp(secondBuyAt)),
    }
    const sellAt = '2026-08-28T14:31:02.000Z'
    const sellBase = fillEvent('crypto-sell', OrderSide.Sell, '1996000000', '201000000')
    const sellFill = { ...sellBase.fill, symbol: 'SOL/USD', feeMicros: '0', occurredAt: sellAt }
    const sell = {
      ...sellBase,
      fill: sellFill,
      contentHash: Result.getOrThrow(canonicalHashV1Result(sellFill)),
      occurredAt: sellAt,
      observedAt: sellAt,
      sourceTimestamp: Result.getOrThrow(sourceTimestamp(sellAt)),
    }
    const rows = await runtime.runPromise(
      Effect.gen(function* () {
        const accounting = yield* FillAccountingStore
        yield* accounting.accountMany([secondBuy, sell])
        yield* readAccountingHistory(
          yield* PgClient.PgClient,
          accountId,
          [buy, secondBuy, sell].map((event) => event.fill),
          makeAccountingHistoryVerifier(config.tigerBeetle.ledger),
        )
        const sql = yield* PgClient.PgClient
        return yield* sql`SELECT
        (sum(quantity_delta_atoms) - (SELECT sum((data->'coinDebit'->>'quantityAtoms')::numeric) FROM broker_fee_accounting))::text AS quantity,
        (sum(cost_basis_delta_micros) - (SELECT sum(coin_cost_basis_micros) FROM broker_fee_accounting))::text AS cost,
        (SELECT sum(net_amount_micros)::text FROM broker_fee_accounting) AS fee_cash,
        (SELECT realized_pnl_micros::text FROM accounting_transactions WHERE side = 'SELL') AS realized
        FROM accounting_transactions`
      }),
    )
    expect(rows).toEqual([{ quantity: '0', cost: '0', fee_cash: '0', realized: '101596000' }])
    expect(await runtime.runPromise(post([]).pipe(Effect.flip))).toMatchObject({ failure: 'invariant' })
  })

  const settlementScenarios = ['crypto', 'cross-date', 'regulatory', 'retained', 'partial', 'overreleased'] as const
  test.each([...settlementScenarios])('crypto fee settlement: %s', async (scenario) => {
    const historical = scenario === 'retained'
    const overreleased = scenario === 'overreleased'
    const hasRegulatory = scenario !== 'crypto' && scenario !== 'cross-date'
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        if (historical || overreleased) {
          yield* resetAndMigratePostgresSchemaWhere((id) => id < (overreleased ? 106 : 105)).pipe(
            Effect.provide(NodeServices.layer),
          )
          // Retain the historical fee migration while using the current cash and account writers.
          yield* sql.withTransaction(cashSettlementMigration)
          yield* cycleEvidenceReaders
          yield* sql`ALTER TABLE account_snapshots
            ADD COLUMN crypto_fee_tier integer CHECK (crypto_fee_tier BETWEEN 1 AND 8),
            DROP CONSTRAINT account_snapshots_schema_version_check`
          yield* sql`ALTER TABLE account_snapshots ADD CONSTRAINT account_snapshots_schema_version_check
            CHECK (schema_version = 'bayn.paper-account-snapshot.v2') NOT VALID`
          // These legacy orders predate brackets. Supply the current report's nullable protection fields
          // without applying later migrations that would replace the retained fee schema under test.
          yield* sql`ALTER TABLE orders ADD COLUMN parent_broker_order_id text, ADD COLUMN stop_price_micros numeric`
          yield* sql`ALTER TABLE intents ADD COLUMN protection jsonb`
        }
        const fence = yield* WriterFence
        const postRetainedAccrual = (kind: 'COIN' | 'CASH') =>
          Effect.gen(function* () {
            const [row] = yield* sql<{
              accrual_id: string
              data: unknown
              ledger_plan_hash: string
            }>`SELECT accrual_id,data,ledger_plan_hash FROM broker_fee_accruals WHERE kind=${kind}`
            if (row === undefined) throw new Error('Missing retained accrual')
            const verified = Result.getOrThrow(prepareFeeAccrual(row.data, config.tigerBeetle.ledger))
            expect(Result.getOrThrow(hashLedgerPlanResult(verified.plan))).toBe(row.ledger_plan_hash)
            yield* journal(journalControl).post(verified.plan)
            yield* sql`UPDATE broker_fee_accruals SET posted_at=${verified.data.observedAt} WHERE accrual_id=${row.accrual_id}`
          })
        const events = yield* BrokerEventStore
        const accounting = yield* FillAccountingStore
        const valuations = yield* ValuationStore
        const authority = yield* AuthorityGenerationStore
        if (authority.readOrInitializeObserveAuthority === undefined) throw new Error('Missing authority initializer')
        const generationHash = hash('settlement-generation')
        yield* authority.readOrInitializeObserveAuthority({ generationHash, maximum: Authority.Observe })
        const cycles = yield* makeCycleStore()
        const start = '2026-08-28T14:30:00.000Z'
        const window = Result.getOrThrow(
          tradingWindow(continuousMarketHours, start, { ...continuousExecutionPolicy, sessionEntryCutoffMs: 0 }),
        )
        if (window === null) throw new Error('Missing continuous window')
        const policy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(defaultJevProtocolDocument.executionModel))
        if (policy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3')
          throw new Error('Unexpected execution policy')
        const draft = Result.getOrThrow(
          makeIntradayCycleDraft(
            {
              cycleBindingId: hash('settlement-cycle'),
              strategyName: 'jev',
              strategyProtocolHash: hash('settlement-protocol'),
              accountId,
              executionPolicy: policy,
            },
            continuousMarketHours,
            window,
          ),
        )
        const acquired = yield* cycles.acquire(draft, start)
        yield* cycles.activate(acquired.cycle.identity.cycleId, start)
        const cycleId = acquired.cycle.identity.cycleId
        const opening = flatAccountEvent()
        const openingReceipt = yield* events.ingest({
          ...opening,
          sourceEventId: 'settlement-opening',
          observedAt: start,
          occurredAt: start,
          account: { ...opening.account, observedAt: start },
        })
        const makeFill = (id: string, side: OrderSide, qty: string, price: string, at: string) => {
          const base = fillEvent(id, side, qty, price)
          const fill = { ...base.fill, intentId: hash(id), symbol: 'ETH/USD', feeMicros: '0', occurredAt: at }
          return {
            ...base,
            fill,
            contentHash: Result.getOrThrow(canonicalHashV1Result(fill)),
            occurredAt: at,
            observedAt: at,
            sourceTimestamp: Result.getOrThrow(sourceTimestamp(at)),
          }
        }
        const retain = (fill: FillEventInput) =>
          Effect.gen(function* () {
            const intentId = hash(fill.fill.fillId)
            if (historical || overreleased) {
              // Preserve the actual pre-cutover format when testing immutable fee migrations.
              yield* sql`INSERT INTO intents(intent_id,schema_version,account_id,client_order_id,symbol,side,order_type,time_in_force,quantity_atoms,notional_limit_micros,state,created_at,updated_at,cycle_id,strategy_name,decision_hash,policy_hash,authority_generation_hash)
          VALUES(${intentId},'bayn.paper-intent.v3',${accountId},${fill.fill.clientOrderId},'ETH/USD',${fill.fill.side},'LIMIT','IOC',${fill.fill.quantityAtoms},'100000000','PLANNED',${fill.occurredAt},${fill.occurredAt},${cycleId},'jev',${hash(fill.fill.fillId + 'decision')},${hash('settlement-policy')},${generationHash})`
            } else {
              const price = BigInt(fill.fill.priceAtoms) / 1000n
              const notional =
                (BigInt(fill.fill.quantityAtoms) * price + (fill.fill.side === OrderSide.Buy ? 999999999n : 0n)) /
                1000000000n
              yield* sql`INSERT INTO intents(intent_id,schema_version,account_id,client_order_id,symbol,side,order_type,time_in_force,quantity_atoms,notional_limit_micros,limit_price_micros,state,created_at,updated_at,cycle_id,strategy_name,decision_hash,policy_hash,authority_generation_hash)
          VALUES(${intentId},'bayn.execution-intent.v5',${accountId},${fill.fill.clientOrderId},'ETH/USD',${fill.fill.side},'LIMIT','IOC',${fill.fill.quantityAtoms},${notional.toString()},${price.toString()},'PLANNED',${fill.occurredAt},${fill.occurredAt},${cycleId},'jev',${hash(fill.fill.fillId + 'decision')},${hash('settlement-policy')},${generationHash})`
            }
            yield* accounting.accountMany([fill])
            return {
              ...order(),
              schemaVersion: 'bayn.order.v3' as const,
              brokerOrderId: fill.fill.brokerOrderId,
              clientOrderId: fill.fill.clientOrderId,
              symbol: 'ETH/USD',
              side: fill.fill.side,
              quantityAtoms: fill.fill.quantityAtoms,
              filledQuantityAtoms: fill.fill.quantityAtoms,
              status: OrderStatus.Filled,
              observedAt: fill.observedAt,
            }
          })
        const buy = makeFill('observed-eth-buy', OrderSide.Buy, '33050000', '2425310000', occurredAt)
        const buyOrder = yield* retain(buy)
        const position = {
          schemaVersion: 'bayn.position.v2' as const,
          accountId,
          symbol: 'ETH/USD',
          quantityAtoms: '32967375',
          costBasisMicros: '79956104',
          averageEntryPriceMicros: '2425310000',
          marketPriceMicros: '2425310000',
          unrealizedPnlMicros: '0',
          marketValueMicros: '79956104',
          observedAt,
        }
        const positionInput = {
          _tag: 'Position' as const,
          broker: Broker.Alpaca,
          accountId,
          sourceEventId: `position:${hash('settlement-net-eth')}:${observedAt}:ETH/USD`,
          contentHash: Result.getOrThrow(canonicalHashV1Result({ sourceHash: hash('settlement-net-eth'), position })),
          occurredAt: observedAt,
          observedAt,
          position,
        }
        const snapshotReceipt = yield* events.ingestPositions(
          positionSnapshot(hash('settlement-net-eth'), [positionInput]),
        )
        const acct = { ...opening.account, cashMicros: '919840000', equityMicros: '999800104', observedAt }
        const acctReceipt = yield* events.ingest({
          ...opening,
          sourceEventId: 'settlement-bought-account',
          contentHash: Result.getOrThrow(canonicalHashV1Result(acct)),
          occurredAt: observedAt,
          observedAt,
          account: acct,
        })
        const valuation = yield* valuations.value({
          accountEventId: acctReceipt.eventId,
          positionSnapshotId: snapshotReceipt.snapshotId,
        })
        const snapshot = {
          account: acct,
          positions: [position],
          positionsObservedAt: observedAt,
          orders: [buyOrder],
          ordersObservedAt: observedAt,
          fills: [buy.fill],
          fees: [],
          cashReportingQuantumMicros: '10000' as const,
          positionSnapshotId: snapshotReceipt.snapshotId,
          accountEventId: acctReceipt.eventId,
          valuation,
          reconciledAt: observedAt,
        }
        yield* retainAccountCashReporting(sql, {
          ...snapshot,
          account: { ...opening.account, observedAt: start },
          accountEventId: openingReceipt.eventId,
          cashReportingQuantumMicros: '1',
        })
        const scorecardFees = Effect.gen(function* () {
          const executionQuality = yield* readExecutionQuality(sql, '2026-08-31', accountId)
          return Result.getOrThrow(buildScorecard({ intraday: [], executionQuality })).executionQuality?.summary
        })
        yield* fence.transaction(prepareObservedCoinFees(sql, snapshot, config.tigerBeetle))
        if (historical || overreleased) yield* fence.transaction(postRetainedAccrual('COIN'))
        else {
          journalControl.failPosts = true
          expect(
            yield* fence
              .transaction(postBrokerFeePlans(sql, journal(journalControl), accountId, config.tigerBeetle))
              .pipe(Effect.flip),
          ).toMatchObject({ failure: 'ledger' })
          const prepared = yield* readFeeAccruals(sql, accountId, config.tigerBeetle)
          expect(prepared.map((row) => [row.coinQuantityAtoms, row.expenseMicros, row.posted])).toEqual([
            ['82625', '200392', false],
          ])
          expect(yield* scorecardFees).toMatchObject({
            postedCoinCostMicros: '0',
            pendingPostedFeeCount: 1,
            observedFeeMicros: '0',
            totalFeeMicros: null,
            avgTotalFeeBps: null,
          })
          journalControl.failPosts = false
          const posted = yield* fence.transaction(
            postBrokerFeePlans(sql, journal(journalControl), accountId, config.tigerBeetle),
          )
          expect(posted.accruals).toEqual(yield* readFeeAccruals(sql, accountId, config.tigerBeetle))
          expect(posted.accruals.every((record) => record.posted)).toBe(true)
          expect(yield* scorecardFees).toMatchObject({
            postedCoinCostMicros: '200392',
            pendingPostedFeeCount: 0,
            observedFeeMicros: '200392',
            totalFeeMicros: null,
            avgTotalFeeBps: null,
          })
        }
        yield* fence.transaction(prepareObservedCoinFees(sql, snapshot, config.tigerBeetle))
        yield* retainAccountCashReporting(sql, snapshot)
        if (historical)
          expect(yield* sql`SELECT count(*)::integer AS count FROM broker_fee_accruals`).toEqual([{ count: 1 }])
        else expect(yield* readFeeAccruals(sql, accountId, config.tigerBeetle)).toHaveLength(1)
        const sellAt = historical ? '2026-08-29T00:01:01.000Z' : '2026-08-28T14:31:01.000Z'
        const sell = makeFill('observed-eth-sell', OrderSide.Sell, '32967375', '2500000000', sellAt)
        const sellOrder = yield* retain(sell)
        const cashAccount = { ...acct, cashMicros: '1002060000', equityMicros: '1002060000', observedAt: sellAt }
        const cashReceipt = yield* events.ingest({
          ...opening,
          sourceEventId: 'settlement-sold-account',
          contentHash: Result.getOrThrow(canonicalHashV1Result(cashAccount)),
          occurredAt: sellAt,
          observedAt: sellAt,
          account: cashAccount,
        })
        const cashSnapshot = {
          ...snapshot,
          account: cashAccount,
          accountEventId: cashReceipt.eventId,
          positions: [],
          orders: [buyOrder, sellOrder],
          reconciledAt: sellAt,
        }
        yield* retainAccountCashReporting(sql, cashSnapshot)
        expect(
          yield* fence
            .transaction(
              Effect.gen(function* () {
                const unknownOpening = { ...acct, observedAt: '2026-08-28T14:31:00.500Z' }
                yield* events.ingest({
                  ...opening,
                  sourceEventId: 'settlement-opening-without-reporting',
                  contentHash: Result.getOrThrow(canonicalHashV1Result(unknownOpening)),
                  occurredAt: unknownOpening.observedAt,
                  observedAt: unknownOpening.observedAt,
                  account: unknownOpening,
                })
                yield* prepareObservedCashFees(sql, cashSnapshot, config.tigerBeetle)
              }),
            )
            .pipe(Effect.flip),
        ).toMatchObject({ failure: 'invariant' })
        if (historical) {
          const [source] = yield* sql<{
            transaction_id: string
            quantity_atoms: string
            price_atoms: string
          }>`SELECT transaction_id,quantity_atoms::text,price_atoms::text FROM accounting_transactions WHERE account_id=${accountId} AND side='SELL'`
          const [projected] = yield* sql<{
            cash: string
          }>`SELECT ((SELECT a.cash_micros FROM account_snapshots a JOIN broker_events e USING(event_id) WHERE a.account_id=${accountId} ORDER BY e.source_sequence LIMIT 1)
            +(SELECT sum(cash_delta_micros) FROM accounting_transactions WHERE account_id=${accountId})
            +COALESCE((SELECT sum(cash_delta_micros) FROM broker_cash_fee_deltas WHERE account_id=${accountId}),0))::text AS cash`
          if (source === undefined || projected === undefined) throw new Error('Missing historical source')
          const legacy = Result.getOrThrow(
            prepareFeeAccrual(
              {
                schemaVersion: 'bayn.broker-fee-accrual.v2',
                kind: 'CASH',
                accountId,
                symbol: 'USD',
                cycleId,
                date: '2026-08-28',
                observedAt: sellAt,
                openingAccountEventId: acctReceipt.eventId,
                openingCashReportingQuantumMicros: '10000',
                accountEventId: cashReceipt.eventId,
                projectedCashMicros: projected.cash,
                observedCashMicros: cashAccount.cashMicros,
                cashReportingQuantumMicros: '10000',
                sourceTrades: [
                  {
                    transactionId: source.transaction_id,
                    quantityAtoms: source.quantity_atoms,
                    priceAtoms: source.price_atoms,
                  },
                ],
              },
              config.tigerBeetle.ledger,
            ),
          )
          const legacyPlanHash = Result.getOrThrow(hashLedgerPlanResult(legacy.plan))
          yield* fence.transaction(sql`INSERT INTO broker_fee_accruals(accrual_id,account_id,kind,symbol,cycle_id,fee_date,account_event_id,observed_at,
            cash_debit_micros,expense_micros,data,content_hash,ledger_plan_hash,tigerbeetle_cluster_id,tigerbeetle_ledger)
            VALUES(${legacy.accrualId},${accountId},'CASH','USD',${cycleId},'2026-08-28',${cashReceipt.eventId},${sellAt},
              ${legacy.cashDebitMicros},${legacy.expenseMicros},${sql.json(legacy.data)},${legacy.contentHash},${legacyPlanHash},${config.tigerBeetle.clusterId.toString()},${config.tigerBeetle.ledger})`)
        } else yield* fence.transaction(prepareObservedCashFees(sql, cashSnapshot, config.tigerBeetle))
        if (historical || overreleased) yield* fence.transaction(postRetainedAccrual('CASH'))
        else yield* fence.transaction(postBrokerFeePlans(sql, journal(journalControl), accountId, config.tigerBeetle))
        if (scenario === 'crypto') {
          // The audit reader cannot see this posted cash accrual until a statement arrives.
          expect(
            yield* sql`SELECT (-sum(cash_delta_micros))::text AS debit
            FROM broker_cash_fee_deltas WHERE account_id=${accountId} AND posted_at IS NOT NULL`,
          ).toEqual([{ debit: '200000' }])
          expect(yield* scorecardFees).toMatchObject({
            postedFeeDebitMicros: '0',
            observedFeeMicros: '200392',
            cryptoCashAccrualsUnverified: true,
            totalFeeMicros: null,
            avgTotalFeeBps: null,
          })
        }
        const regulatory = {
          accountId,
          activityId: 'historical-regulatory-fee',
          date: '2026-08-28',
          netAmountMicros: '-1140000',
        }
        const regulatoryPlan = brokerFeeLedgerPlan(
          accountId,
          regulatory.activityId,
          '-940000',
          config.tigerBeetle.ledger,
        )
        if (historical) {
          const [accrual] = yield* sql<{
            accrual_id: string
          }>`SELECT accrual_id FROM broker_fee_accruals WHERE kind='CASH'`
          if (accrual === undefined) throw new Error('Missing historical cash accrual')
          const readEvidence = {
            requestId: 'settled-fees',
            status: 200,
            contentHash: hash('settled-fees'),
            observedAt: sellAt,
          }
          yield* fence.transaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO broker_fee_accounting(account_id,activity_id,fee_date,net_amount_micros,data,read_evidence,content_hash,ledger_plan_hash,tigerbeetle_cluster_id,tigerbeetle_ledger,first_observed_at)
              VALUES(${accountId},${regulatory.activityId},${regulatory.date},${regulatory.netAmountMicros},${sql.json(regulatory)},${sql.json(readEvidence)},
                ${Result.getOrThrow(canonicalHashV1Result({ schemaVersion: 'bayn.broker-fee.v1', ...regulatory }))},${Result.getOrThrow(hashLedgerPlanResult(regulatoryPlan))},${config.tigerBeetle.clusterId.toString()},${config.tigerBeetle.ledger},${sellAt})`
              yield* sql`INSERT INTO broker_fee_accrual_matches(accrual_id,account_id,activity_id,activity_cash_micros,accrual_cash_micros)
              VALUES(${accrual.accrual_id},${accountId},${regulatory.activityId},200000,200000)`
            }),
          )
          yield* journal(journalControl).post(regulatoryPlan)
          yield* sql`UPDATE broker_fee_accounting SET posted_at=${sellAt} WHERE activity_id=${regulatory.activityId}`
          yield* PgMigrator.run({
            loader: migrationLoader.pipe(Effect.map((rows) => rows.filter(([id]) => id < 108))),
            table: 'schema_migrations',
          }).pipe(Effect.provide(NodeServices.layer))
        }
        if (historical) {
          const retained = yield* readFeeAccruals(sql, accountId, config.tigerBeetle)
          const beforePosts = journalControl.postCount
          expect(retained.every((row) => row.posted)).toBe(true)
          expect(
            yield* sql`SELECT count(*)::integer AS count FROM broker_fee_posting_acknowledgements WHERE source_kind='ACCRUAL'`,
          ).toEqual([{ count: 0 }])
          expect(
            yield* postFeeAccruals(sql, journal(journalControl), accountId, config.tigerBeetle, 'verify-only').pipe(
              Effect.flip,
            ),
          ).toMatchObject({ failure: 'invariant' })
          expect(yield* readFeeAccruals(sql, accountId, config.tigerBeetle)).toEqual(retained)
          expect(
            yield* sql`SELECT count(*)::integer AS count FROM broker_fee_posting_acknowledgements WHERE source_kind='ACCRUAL'`,
          ).toEqual([{ count: 0 }])
          expect(journalControl.postCount).toBe(beforePosts)
        }
        expect(
          (yield* readFeeAccruals(sql, accountId, config.tigerBeetle))
            .toSorted((left, right) => left.data.kind.localeCompare(right.data.kind))
            .map((row) => [row.data.kind, row.expenseMicros, row.posted]),
        ).toEqual([
          ['CASH', '200000', true],
          ['COIN', '200392', true],
        ])
        expect(cashAccrualReportingOffsetMicros(yield* readFeeAccruals(sql, accountId, config.tigerBeetle))).toBe(
          historical ? '0' : '-1942',
        )
        const cashAccrual = (yield* readFeeAccruals(sql, accountId, config.tigerBeetle)).find(
          (row) => row.data.kind === 'CASH',
        )
        expect(String(cashAccrual?.settlement_date)).toBe(sellAt.slice(0, 10))
        expect(cashAccrual?.data).toMatchObject({
          schemaVersion: 'bayn.broker-fee-accrual.v2',
          openingAccountEventId: acctReceipt.eventId,
          openingCashReportingQuantumMicros: '10000',
        })
        yield* fence
          .transaction(sql`INSERT INTO broker_fee_accruals(
            accrual_id,account_id,kind,symbol,cycle_id,fee_date,position_snapshot_id,account_event_id,observed_at,
            coin_quantity_atoms,cash_debit_micros,expense_micros,data,content_hash,ledger_plan_hash,tigerbeetle_cluster_id,tigerbeetle_ledger)
            SELECT ${hash('forged-opening-precision')},account_id,kind,symbol,cycle_id,fee_date,position_snapshot_id,account_event_id,observed_at,
              coin_quantity_atoms,cash_debit_micros,expense_micros,jsonb_set(data,'{openingCashReportingQuantumMicros}','"1"'::jsonb),content_hash,ledger_plan_hash,tigerbeetle_cluster_id,tigerbeetle_ledger
            FROM broker_fee_accruals WHERE kind='CASH'`)
          .pipe(Effect.flip)
        expect(yield* readFeeAccruals(sql, accountId, config.tigerBeetle)).toHaveLength(2)
        if (scenario === 'partial' || overreleased) {
          if (cashAccrual === undefined) throw new Error('Missing cash accrual')
          const partial: Observed<FeeActivity> = {
            value: {
              accountId,
              activityId: 'partial-cash-fee',
              date: sellAt.slice(0, 10),
              cryptoCashFee: true,
              netAmountMicros: '-190000',
            },
            evidence: {
              requestId: 'partial-fee-read',
              status: 200,
              contentHash: hash('partial-fee-read'),
              observedAt: sellAt,
            },
          }
          const originalPlan = brokerFeeLedgerPlan(
            accountId,
            partial.value.activityId,
            '10000',
            config.tigerBeetle.ledger,
          )
          const originalPlanHash = Result.getOrThrow(hashLedgerPlanResult(originalPlan))
          if (overreleased) {
            yield* fence.transaction(
              Effect.gen(function* () {
                yield* sql`INSERT INTO broker_fee_accounting(account_id,activity_id,fee_date,net_amount_micros,data,read_evidence,content_hash,ledger_plan_hash,tigerbeetle_cluster_id,tigerbeetle_ledger,first_observed_at)
                VALUES(${accountId},${partial.value.activityId},${partial.value.date},${partial.value.netAmountMicros},${sql.json(partial.value)},${sql.json(partial.evidence)},
                  ${Result.getOrThrow(canonicalHashV1Result({ schemaVersion: 'bayn.broker-fee.v1', ...partial.value }))},${originalPlanHash},${config.tigerBeetle.clusterId.toString()},${config.tigerBeetle.ledger},${sellAt})`
                yield* sql`INSERT INTO broker_fee_accrual_matches(accrual_id,account_id,activity_id,activity_cash_micros,accrual_cash_micros)
                VALUES(${cashAccrual.accrualId},${accountId},${partial.value.activityId},190000,200000)`
              }),
            )
            yield* journal(journalControl).post(originalPlan)
            yield* sql`UPDATE broker_fee_accounting SET posted_at=${sellAt} WHERE activity_id=${partial.value.activityId}`
            yield* PgMigrator.run({
              loader: migrationLoader.pipe(Effect.map((rows) => rows.filter(([id]) => id < 108))),
              table: 'schema_migrations',
            }).pipe(Effect.provide(NodeServices.layer))
          } else {
            expect(
              yield* fence
                .transaction(
                  Effect.gen(function* () {
                    yield* sql`INSERT INTO broker_fee_accounting(account_id,activity_id,fee_date,net_amount_micros,data,read_evidence,content_hash,ledger_plan_hash,tigerbeetle_cluster_id,tigerbeetle_ledger,first_observed_at)
                VALUES(${accountId},${partial.value.activityId},${partial.value.date},${partial.value.netAmountMicros},${sql.json(partial.value)},${sql.json(partial.evidence)},
                  ${Result.getOrThrow(canonicalHashV1Result({ schemaVersion: 'bayn.broker-fee.v1', ...partial.value }))},${originalPlanHash},${config.tigerBeetle.clusterId.toString()},${config.tigerBeetle.ledger},${sellAt})`
                    yield* sql`INSERT INTO broker_fee_accrual_matches(accrual_id,account_id,activity_id,activity_cash_micros,accrual_cash_micros)
                VALUES(${cashAccrual.accrualId},${accountId},${partial.value.activityId},190000,200000)`
                  }),
                )
                .pipe(Effect.flip),
            ).toMatchObject({ _tag: 'WriterFenceError' })
          }
          const settle = (items: readonly Observed<FeeActivity>[]) =>
            Effect.gen(function* () {
              yield* fence.transaction(prepareFeeActivities(sql, accountId, items, config.tigerBeetle))
              return yield* fence.transaction(
                postBrokerFeePlans(sql, journal(journalControl), accountId, config.tigerBeetle),
              )
            })
          if (overreleased) {
            yield* fence.transaction(prepareFeeActivities(sql, accountId, [partial], config.tigerBeetle))
            // These retained plans were explicitly posted above. Acknowledge only those plans,
            // leaving the newly prepared correction unposted so its guard is exercised directly.
            yield* fence.transaction(sql`INSERT INTO broker_fee_posting_acknowledgements(account_id,source_kind,source_id,ledger_plan_hash)
              SELECT account_id,'ACCRUAL',accrual_id,ledger_plan_hash FROM broker_fee_accruals
                WHERE account_id=${accountId} AND posted_at IS NOT NULL
              UNION ALL
              SELECT account_id,'ACTIVITY',activity_id,ledger_plan_hash FROM broker_fee_accounting
                WHERE account_id=${accountId} AND posted_at IS NOT NULL`)
            const beforePosts = journalControl.postCount
            const retainedCorrections =
              yield* sql`SELECT correction_id,posted_at FROM broker_fee_match_corrections ORDER BY correction_id`
            const retainedAcknowledgements =
              yield* sql`SELECT * FROM broker_fee_posting_acknowledgements ORDER BY account_id,source_kind,source_id`
            expect(
              yield* fence
                .transaction(
                  postBrokerFeePlans(sql, journal(journalControl), accountId, config.tigerBeetle, 'verify-only'),
                )
                .pipe(Effect.flip),
            ).toMatchObject({
              failure: 'invariant',
              message: 'Fee correction posting requires an independently committed preparation',
            })
            expect(
              yield* sql`SELECT correction_id,posted_at FROM broker_fee_match_corrections ORDER BY correction_id`,
            ).toEqual(retainedCorrections)
            expect(
              yield* sql`SELECT * FROM broker_fee_posting_acknowledgements ORDER BY account_id,source_kind,source_id`,
            ).toEqual(retainedAcknowledgements)
            expect(journalControl.postCount).toBe(beforePosts)
            journalControl.failPosts = true
            expect(yield* settle([partial]).pipe(Effect.flip)).toMatchObject({ failure: 'ledger' })
            expect(
              yield* sql`SELECT cash_debit_micros::text,posted_at IS NULL AS pending FROM broker_fee_match_corrections`,
            ).toEqual([{ cash_debit_micros: '10000', pending: true }])
            journalControl.failPosts = false
          }
          const partialResult = yield* settle([partial])
          expect(partialResult.cashDeltaMicros).toBe('0')
          const posts = journalControl.postCount
          expect(yield* settle([partial])).toEqual(partialResult)
          expect(journalControl.postCount).toBe(posts)
          if (!overreleased) {
            expect(
              yield* sql`SELECT (-sum(cash_delta_micros))::text AS debit
              FROM broker_cash_fee_deltas WHERE account_id=${accountId} AND posted_at IS NOT NULL`,
            ).toEqual([{ debit: '200000' }])
            expect(yield* scorecardFees).toMatchObject({
              postedFeeDebitMicros: '190000',
              observedFeeMicros: '390392',
              cryptoCashAccrualsUnverified: true,
              totalFeeMicros: null,
              avgTotalFeeBps: null,
            })
          }
          const partialAccruals = yield* readFeeAccruals(sql, accountId, config.tigerBeetle)
          expect(partialAccruals.find((row) => row.data.kind === 'CASH')?.matched_cash_micros).toBe('190000')
          expect(cashAccrualReportingOffsetMicros(partialAccruals)).toBe('-1942')
          const [projection] = yield* sql<{
            cash: string
          }>`SELECT ((SELECT a.cash_micros FROM account_snapshots a JOIN broker_events e USING(event_id) WHERE a.account_id=${accountId} ORDER BY e.source_sequence LIMIT 1)
            +(SELECT sum(cash_delta_micros) FROM accounting_transactions WHERE account_id=${accountId})
            +(SELECT sum(cash_delta_micros) FROM broker_cash_fee_deltas WHERE account_id=${accountId}))::text AS cash`
          if (projection === undefined) throw new Error('Missing cash projection')
          const reported = reportedCashMicros(
            (BigInt(projection.cash) + BigInt(cashAccrualReportingOffsetMicros(partialAccruals))).toString(),
            '10000',
          )
          expect(reported).toBe(cashAccount.cashMicros)
          expect(reported).not.toBe((BigInt(cashAccount.cashMicros) + 10000n).toString())
          expect(
            yield* sql`SELECT activity_cash_micros::text,accrual_cash_micros::text FROM broker_fee_accrual_matches WHERE activity_id=${partial.value.activityId}`,
          ).toEqual([{ activity_cash_micros: '190000', accrual_cash_micros: overreleased ? '200000' : '190000' }])
          if (overreleased)
            expect(
              yield* sql`SELECT ledger_plan_hash FROM broker_fee_accounting WHERE activity_id=${partial.value.activityId}`,
            ).toEqual([{ ledger_plan_hash: originalPlanHash }])
          const rest: Observed<FeeActivity> = {
            ...partial,
            value: { ...partial.value, activityId: 'remaining-cash-fee', netAmountMicros: '-16046' },
          }
          const final = yield* settle([partial, rest])
          expect(final.cashDeltaMicros).toBe('-6046')
          const finalAccruals = yield* readFeeAccruals(sql, accountId, config.tigerBeetle)
          expect(finalAccruals.find((row) => row.data.kind === 'CASH')?.matched_cash_micros).toBe('200000')
          expect(cashAccrualReportingOffsetMicros(finalAccruals)).toBe('0')
          expect(yield* sql`SELECT count(*)::integer AS count FROM broker_fee_match_corrections`).toEqual([
            { count: overreleased ? 1 : 0 },
          ])
          const finalPosts = journalControl.postCount
          expect(yield* settle([partial, rest])).toEqual(final)
          expect(journalControl.postCount).toBe(finalPosts)
          return
        }
        const fees: Observed<FeeActivity>[] = [
          {
            value: {
              accountId,
              activityId: 'settled-coin-fee',
              date: '2026-08-28',
              netAmountMicros: '0',
              coinDebit: { symbol: 'ETH/USD', quantityAtoms: '82625', priceAtoms: '2425310000000' },
            },
            evidence: {
              requestId: 'settled-fees',
              status: 200,
              contentHash: hash('settled-fees'),
              observedAt: sellAt,
            },
          },
          {
            value: {
              accountId,
              activityId: 'settled-cash-fee',
              date: sellAt.slice(0, 10),
              cryptoCashFee: true as const,
              netAmountMicros: '-206046',
            },
            evidence: {
              requestId: 'settled-fees',
              status: 200,
              contentHash: hash('settled-fees'),
              observedAt: sellAt,
            },
          },
        ]
        if (hasRegulatory)
          fees.push({
            value: regulatory,
            evidence: {
              requestId: 'settled-fees',
              status: 200,
              contentHash: hash('settled-fees'),
              observedAt: sellAt,
            },
          })
        if (scenario === 'cross-date') {
          for (const fee of fees) {
            Object.assign(fee.value, {
              sourceCreatedAt: `${sellAt.slice(0, 19)}.123456000Z`,
              date: '2026-08-31',
            })
            Object.assign(fee.evidence, { observedAt: '2026-08-31T08:00:00.000Z' })
          }
          const first = fees[0]
          if (first === undefined || first.value.coinDebit === undefined) throw new Error('Missing coin fee')
          const { sourceCreatedAt: _sourceCreatedAt, ...withoutSource } = first.value
          for (const invalid of [
            withoutSource,
            { ...first.value, sourceCreatedAt: '2026-08-29T14:31:01.123456000Z' },
            { ...first.value, sourceCreatedAt: '2026-08-31T08:00:00.000000001Z' },
            { ...first.value, accountId: 'other-account' },
            { ...first.value, coinDebit: { ...first.value.coinDebit, quantityAtoms: '82626' } },
          ]) {
            expect(
              yield* fence
                .transaction(
                  prepareFeeActivities(
                    sql,
                    accountId,
                    [{ ...first, value: invalid }, ...fees.slice(1)],
                    config.tigerBeetle,
                  ),
                )
                .pipe(Effect.flip),
            ).toMatchObject({ _tag: 'ReconciliationStoreError' })
          }
        }
        const post = Effect.gen(function* () {
          yield* fence.transaction(prepareFeeActivities(sql, accountId, fees, config.tigerBeetle))
          return yield* fence.transaction(
            postBrokerFeePlans(sql, journal(journalControl), accountId, config.tigerBeetle),
          )
        })
        if (historical) {
          yield* fence.transaction(prepareFeeActivities(sql, accountId, fees, config.tigerBeetle))
          expect(yield* sql`SELECT count(*)::integer AS count FROM broker_fee_match_corrections`).toEqual([
            { count: 1 },
          ])
          journalControl.failPosts = true
          expect(
            yield* fence
              .transaction(postBrokerFeePlans(sql, journal(journalControl), accountId, config.tigerBeetle))
              .pipe(Effect.flip),
          ).toMatchObject({ failure: 'ledger' })
          expect(yield* sql`SELECT posted_at IS NULL AS pending FROM broker_fee_match_corrections`).toEqual([
            { pending: true },
          ])
          journalControl.failPosts = false
        }
        const result = yield* post
        if (scenario === 'cross-date') {
          expect(
            yield* sql`SELECT fee_date::text,data ? 'sourceCreatedAt' AS provenance_in_content,
              read_evidence->>'sourceCreatedAt' AS source_created_at FROM broker_fee_accounting ORDER BY activity_id`,
          ).toEqual([
            {
              fee_date: '2026-08-31',
              provenance_in_content: false,
              source_created_at: '2026-08-28T14:31:01.123456000Z',
            },
            {
              fee_date: '2026-08-31',
              provenance_in_content: false,
              source_created_at: '2026-08-28T14:31:01.123456000Z',
            },
          ])
        }
        const posts = journalControl.postCount
        expect(yield* post).toEqual(result)
        expect(journalControl.postCount).toBe(posts)
        if (!historical) {
          // This account already booked its ETH inventory loss before the matching fee activity arrived.
          expect(yield* scorecardFees).toMatchObject({
            totalFillFeeMicros: '0',
            postedFeeDebitMicros: hasRegulatory ? '1346046' : '206046',
            postedCoinCostMicros: '200392',
            observedFeeMicros: hasRegulatory ? '1546438' : '406438',
            cryptoCashAccrualsUnverified: true,
            totalFeeMicros: null,
            avgTotalFeeBps: null,
          })
        }
        if (scenario === 'cross-date') {
          const first = fees[0]
          if (first === undefined) throw new Error('Missing source fee')
          expect(
            yield* fence
              .transaction(
                prepareFeeActivities(
                  sql,
                  accountId,
                  [
                    { ...first, value: { ...first.value, sourceCreatedAt: '2026-08-28T14:31:01.123456001Z' } },
                    ...fees.slice(1),
                  ],
                  config.tigerBeetle,
                ),
              )
              .pipe(Effect.flip),
          ).toMatchObject({ failure: 'invariant', message: 'broker fee source timestamp changed' })
          const future = yield* fence
            .transaction(sql`
            INSERT INTO broker_fee_accounting(account_id,activity_id,fee_date,net_amount_micros,coin_cost_basis_micros,
              data,read_evidence,content_hash,ledger_plan_hash,tigerbeetle_cluster_id,tigerbeetle_ledger,first_observed_at)
            SELECT account_id,activity_id||':future',fee_date,net_amount_micros,coin_cost_basis_micros,
              data||jsonb_build_object('activityId',activity_id||':future'),
              read_evidence||jsonb_build_object('sourceCreatedAt','2026-08-31T08:00:00.000000001Z'),
              content_hash,ledger_plan_hash,tigerbeetle_cluster_id,tigerbeetle_ledger,first_observed_at
            FROM broker_fee_accounting WHERE activity_id=${first.value.activityId}
          `)
            .pipe(Effect.flip)
          expect(JSON.stringify(future)).toContain('broker_fee_source_created_at_check')
        }
        expect(result.cashDeltaMicros).toBe(hasRegulatory ? '-1146046' : '-6046')
        expect(cashAccrualReportingOffsetMicros(yield* readFeeAccruals(sql, accountId, config.tigerBeetle))).toBe('0')
        expect(result.plans.flatMap((plan) => plan.transfers).map((transfer) => transfer.amount)).toEqual(
          historical ? [200000n, 940000n, 6046n] : hasRegulatory ? [1140000n, 6046n] : [6046n],
        )
        if (historical) {
          const [original] = yield* sql<{
            ledger_plan_hash: string
          }>`SELECT ledger_plan_hash FROM broker_fee_accounting WHERE activity_id=${regulatory.activityId}`
          expect(original?.ledger_plan_hash).toBe(Result.getOrThrow(hashLedgerPlanResult(regulatoryPlan)))
          expect(
            yield* sql`SELECT count(*)::integer AS count,bool_and(posted_at IS NOT NULL) AS posted FROM broker_fee_match_corrections`,
          ).toEqual([{ count: 1, posted: true }])
          expect(
            yield* sql`SELECT count(*)::integer AS count FROM broker_fee_accrual_matches WHERE activity_id=${regulatory.activityId}`,
          ).toEqual([{ count: 1 }])
          const [cash] = yield* sql<{
            cash: string
          }>`SELECT ((SELECT a.cash_micros FROM account_snapshots a JOIN broker_events e USING(event_id) WHERE a.account_id=${accountId} ORDER BY e.source_sequence LIMIT 1)
            +(SELECT sum(cash_delta_micros) FROM accounting_transactions WHERE account_id=${accountId})
            +(SELECT sum(cash_delta_micros) FROM broker_cash_fee_deltas WHERE account_id=${accountId}))::text AS cash`
          expect(cash?.cash).toBe('1000915896')
          expect(reportedCashMicros(String(cash?.cash), '10000')).toBe('1000920000')
        }
        if (scenario === 'regulatory') {
          expect(
            yield* sql`SELECT count(*)::integer AS count FROM broker_fee_accrual_matches WHERE activity_id=${regulatory.activityId}`,
          ).toEqual([{ count: 0 }])
          expect(yield* sql`SELECT count(*)::integer AS count FROM broker_fee_match_corrections`).toEqual([
            { count: 0 },
          ])
        }
        const [postingCut] = yield* sql<{ posted_at: Date }>`SELECT max(at) AS posted_at FROM (
          SELECT posted_at AS at FROM broker_fee_match_corrections
          UNION ALL SELECT acknowledged_at FROM broker_fee_posting_acknowledgements) postings`
        const reportAt = new Date(
          Math.max(Date.parse(sellAt), postingCut?.posted_at?.getTime() ?? 0) + 2000,
        ).toISOString()
        {
          const settledAccount = {
            ...cashAccount,
            cashMicros: hasRegulatory ? '1000920000' : cashAccount.cashMicros,
            equityMicros: hasRegulatory ? '1000920000' : cashAccount.equityMicros,
            observedAt: reportAt,
          }
          const settledReceipt = yield* events.ingest({
            ...opening,
            sourceEventId: 'after-regulatory-settlement',
            contentHash: Result.getOrThrow(canonicalHashV1Result(settledAccount)),
            occurredAt: reportAt,
            observedAt: reportAt,
            account: settledAccount,
          })
          yield* retainAccountCashReporting(sql, {
            ...cashSnapshot,
            account: settledAccount,
            accountEventId: settledReceipt.eventId,
          })
        }
        yield* sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at) VALUES(${hash('settlement-report-cut')},'bayn.paper-reconciliation.v1',${accountId},${hash('settlement-report-state')},${hash('settlement-report-state')},${hash('settlement-report-content')},'EXACT','[]'::jsonb,${reportAt})`
        yield* fence.transaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE autonomous_cycles ON COMMIT DROP AS SELECT * FROM public.autonomous_cycles`
            yield* sql`UPDATE autonomous_cycles SET state='COMPLETED',terminal_at=${sellAt},execution_close_at=${sellAt}`
            const report = yield* readForwardPerformancePostgres(sql, accountId, undefined, fence)
            expect(report.cashReportingPrecisionKnown).toBe(true)
            expect(report.cashYieldEvidence).toMatchObject({
              schemaVersion: 'bayn.forward-performance-cash-yield-evidence.v3',
              cashYieldMicros: '0',
              openingCashReportingQuantumMicros: '1',
              closingCashReportingQuantumMicros: '10000',
            })
            expect(report.cashYieldEvidence?.accountedCashDeltaMicros).toBe(hasRegulatory ? '915896' : '2055896')
          }),
        )
        yield* readAccountingHistory(
          yield* PgClient.PgClient,
          accountId,
          [buy, sell].map((event) => event.fill),
          makeAccountingHistoryVerifier(config.tigerBeetle.ledger),
        )
        expect(
          yield* sql`SELECT sum(quantity_atoms)::text AS quantity,sum(cost_basis_micros)::text AS cost FROM broker_inventory_debits WHERE posted`,
        ).toEqual([{ quantity: '82625', cost: '200392' }])
        expect(
          yield* sql`SELECT (sum(quantity_delta_atoms)-(SELECT sum(quantity_atoms) FROM broker_inventory_debits WHERE posted))::text AS quantity,(sum(cost_basis_delta_micros)-(SELECT sum(cost_basis_micros) FROM broker_inventory_debits WHERE posted))::text AS cost FROM accounting_transactions`,
        ).toEqual([{ quantity: '0', cost: '0' }])
      }),
    )
  })

  test('recovers delayed broker fee posting and rejects changed or missing activity identities', async () => {
    await runtime.runPromise(Effect.flatMap(BrokerEventStore, (events) => events.ingest(flatAccountEvent())))
    const fees = ['-210000', '-10000', '-10000'].map((netAmountMicros, index) => ({
      value: { accountId, activityId: `fee-${index}`, date: '2026-08-28', netAmountMicros },
      evidence: { requestId: 'fee-request', status: 200, contentHash: hash('fee-response'), observedAt },
    }))
    const post = (items: typeof fees) =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        yield* fence.transaction(prepareFeeActivities(sql, accountId, items, config.tigerBeetle))
        return yield* fence.transaction(postBrokerFeePlans(sql, journal(journalControl), accountId, config.tigerBeetle))
      })
    const prebaseline = fees.map((item) => ({ ...item, value: { ...item.value, date: '2026-08-27' } }))
    expect(await runtime.runPromise(post(prebaseline).pipe(Effect.flip))).toMatchObject({ failure: 'invariant' })
    expect(journalControl.postCount).toBe(0)
    const retryStarted = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return (yield* sql<{ at: Date }>`SELECT clock_timestamp() AS at`)[0]?.at
      }),
    )
    if (retryStarted === undefined) throw new Error('Missing database retry clock')
    journalControl.failPosts = true
    const failed = await runtime.runPromise(post(fees).pipe(Effect.flip))
    expect(failed).toMatchObject({ failure: 'ledger' })
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        expect(yield* sql`SELECT count(*)::integer AS count FROM broker_fee_posting_acknowledgements`).toEqual([
          { count: 0 },
        ])
      }),
    )
    journalControl.failPosts = false
    const recovered = await runtime.runPromise(post(fees))
    const replay = await runtime.runPromise(post(fees))
    expect(replay).toEqual(recovered)
    expect(recovered.fees.reduce((sum, fee) => sum + BigInt(fee.netAmountMicros), 0n)).toBe(-230000n)
    expect(journalControl.postCount).toBe(4)
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        expect(
          yield* sql`SELECT count(*)::integer AS count,bool_and(a.acknowledged_at>=${retryStarted}::timestamptz
        AND f.posted_at>=${retryStarted}::timestamptz) AS actual_retry_clock
        FROM broker_fee_posting_acknowledgements a JOIN broker_fee_accounting f
          ON a.account_id=f.account_id AND a.source_id=f.activity_id WHERE a.source_kind='ACTIVITY'`,
        ).toEqual([{ count: 3, actual_retry_clock: true }])
        yield* sql`UPDATE broker_fee_posting_acknowledgements SET acknowledged_at=clock_timestamp()`.pipe(Effect.flip)
        yield* sql`DELETE FROM broker_fee_posting_acknowledgements`.pipe(Effect.flip)
        yield* sql`TRUNCATE broker_fee_posting_acknowledgements`.pipe(Effect.flip)
        yield* sql`INSERT INTO broker_fee_posting_acknowledgements(account_id,source_kind,source_id,ledger_plan_hash,acknowledged_at)
        SELECT account_id,'ACTIVITY',activity_id,ledger_plan_hash,first_observed_at FROM broker_fee_accounting LIMIT 1`.pipe(
          Effect.flip,
        )
      }),
    )
    const changed = fees.map((item, index) =>
      index === 0 ? { ...item, value: { ...item.value, netAmountMicros: '-220000' } } : item,
    )
    expect(await runtime.runPromise(post(changed).pipe(Effect.flip))).toMatchObject({ failure: 'invariant' })
    expect(await runtime.runPromise(post([]).pipe(Effect.flip))).toMatchObject({ failure: 'invariant' })
    const rows = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* sql`SELECT count(*)::integer AS count, sum(net_amount_micros)::text AS net FROM broker_fee_accounting WHERE posted_at IS NOT NULL`
      }),
    )
    expect(rows).toEqual([{ count: 3, net: '-230000' }])
    const forward = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* readForwardPerformancePostgres(sql, accountId)
      }),
    )
    expect(forward.brokerFeeRecords).toHaveLength(3)
    expect(forward.generationBrokerFeeIds).toEqual(['fee-0', 'fee-1', 'fee-2'])
    expect(forward.ambiguousBrokerFeeCount).toBe(0)
    const cuts = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const reports = []
        const [acknowledgedCut] = yield* sql<{ at: Date }>`SELECT clock_timestamp() AS at`
        if (acknowledgedCut === undefined) throw new Error('Missing posting cut')
        for (const cut of [occurredAt, acknowledgedCut.at.toISOString()]) {
          yield* sql`INSERT INTO reconciliations (
            reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
            content_hash, status, discrepancies, reconciled_at
          ) VALUES (
            ${hash(`fee-cut-${cut}`)}, 'bayn.paper-reconciliation.v1', ${accountId}, ${hash('fee-cut-state')},
            ${hash('fee-cut-state')}, ${hash(`fee-cut-content-${cut}`)}, 'EXACT', '[]'::jsonb, ${cut}::timestamptz
          )`
          reports.push(yield* readForwardPerformancePostgres(sql, accountId))
        }
        return reports
      }),
    )
    expect(cuts.map((report) => report.postReconciliationActivityCount)).toEqual([3, 0])
    for (const report of cuts) {
      expect(report.brokerFeeRecords).toEqual(forward.brokerFeeRecords)
      expect(report.generationBrokerFeeIds).toEqual(forward.generationBrokerFeeIds)
    }
  })

  test('rejects reconciliations carrying a different retained account or position body before posting', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ReconciliationStore
        const events = yield* BrokerEventStore
        const sql = yield* PgClient.PgClient
        const flat = yield* ingestReconciliationCut(false, false)
        const unrelated = hash('unrelated same-account inventory')
        const different = yield* events.ingestPositions(
          positionSnapshot(unrelated, [positionEvent(unrelated, 'NVDA', '1000000000', '100000000')]),
        )
        const inventoryError = yield* Effect.flip(
          reconcileSnapshot(store, { ...flat, positionSnapshotId: different.snapshotId }),
        )
        expect(inventoryError).toMatchObject({
          failure: 'invariant',
          message: expect.stringContaining('Positions differ from their retained broker snapshot'),
        })
        const position = positionEvent(unrelated, 'NVDA', '2000000000', '200000000').position
        expect(
          yield* Effect.flip(
            reconcileSnapshot(store, {
              ...flat,
              positions: [position],
              positionSnapshotId: different.snapshotId,
            }),
          ),
        ).toMatchObject({ failure: 'invariant' })
        const cashError = yield* Effect.flip(
          reconcileSnapshot(store, {
            ...flat,
            account: { ...flat.account, buyingPowerMicros: '1' },
          }),
        )
        expect(cashError).toMatchObject({ failure: 'invariant' })
        expect(yield* sql`SELECT count(*)::int AS count FROM reconciliations`).toEqual([{ count: 0 }])
        expect(journalControl.postCount).toBe(0)
        const authentic = yield* reconcileSnapshot(store, flat)
        expect(authentic.reconciliation.status).toBe(ReconciliationStatus.Exact)
      }),
    )
  })

  test('binds the submit cache to the latest exact reconciliation, broker observations and authority version', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const authority = yield* AuthorityGenerationStore
        const store = yield* ReconciliationStore
        const sql = yield* PgClient.PgClient
        if (authority.readOrInitializeObserveAuthority === undefined)
          return yield* Effect.die('missing native authority initializer')
        const generationHash = hash('broker-state-cache-generation')
        const state = yield* authority.readOrInitializeObserveAuthority({ generationHash, maximum: Authority.Observe })
        const account = flatAccountEvent()
        const snapshot = yield* retainBrokerCut(account, positionSnapshot(hash('cache-empty-positions'), []), {
          reconciledAt: '2026-08-28T14:32:00.000Z',
        })
        const exact = yield* reconcileSnapshot(store, snapshot)
        const version = {
          reconciliationId: exact.reconciliation.reconciliationId,
          reconciledAt: exact.reconciliation.reconciledAt,
          authorityGenerationHash: generationHash,
          authorityVersion: state.version,
        }
        yield* verifyBrokerStateVersion(sql, accountId, version, hash('current-intent'), false)
        const newer = yield* reconcileSnapshot(store, { ...snapshot, reconciledAt: '2026-08-28T14:33:00.000Z' })
        expect(
          (yield* verifyBrokerStateVersion(sql, accountId, version, hash('current-intent'), false).pipe(Effect.flip))
            .failure,
        ).toBe('invariant')
        const latestVersion = {
          ...version,
          reconciliationId: newer.reconciliation.reconciliationId,
          reconciledAt: newer.reconciliation.reconciledAt,
        }
        yield* verifyBrokerStateVersion(sql, accountId, latestVersion, hash('current-intent'), false)
        expect(
          (yield* verifyBrokerStateVersion(
            sql,
            accountId,
            { ...latestVersion, authorityVersion: state.version + 1 },
            hash('current-intent'),
            false,
          ).pipe(Effect.flip)).failure,
        ).toBe('invariant')
        expect(
          (yield* verifyBrokerStateVersion(
            sql,
            accountId,
            { ...latestVersion, reconciledAt: '2026-08-28T14:35:00.000Z' },
            hash('current-intent'),
            false,
          ).pipe(Effect.flip)).failure,
        ).toBe('invariant')
        yield* sql`INSERT INTO broker_activity_events(
            account_id,source_event_id,transport_event_id,source_event_hash,source_revision,ref_id,
            activity_type,session_id,request_id,received_at,activity_json
          ) VALUES (
            ${accountId},'00000000000000000000000001',${hash('cache-activity-transport')},
            ${hash('cache-activity-source')},${'a'.repeat(40)},'00000000-0000-4000-8000-000000000001',
            'TRD','cache-activity-session','cache-activity-request','2026-08-28T14:34:00.000Z','{}'
          )`
        expect(
          (yield* verifyBrokerStateVersion(sql, accountId, latestVersion, hash('current-intent'), false).pipe(
            Effect.flip,
          )).failure,
        ).toBe('invariant')
        const laterAt = '2026-08-28T14:34:00.000Z'
        yield* (yield* BrokerEventStore).ingest({
          ...account,
          sourceEventId: 'new-cache-account',
          observedAt: laterAt,
          account: { ...account.account, observedAt: laterAt },
        })
        expect(
          (yield* verifyBrokerStateVersion(sql, accountId, latestVersion, hash('current-intent'), false).pipe(
            Effect.flip,
          )).failure,
        ).toBe('invariant')
        yield* (yield* AuthorityRestrictionStore).restrictAuthority('cache test restriction', laterAt)
        expect(
          (yield* verifyBrokerStateVersion(
            sql,
            accountId,
            { ...latestVersion, reconciledAt: laterAt },
            hash('current-intent'),
            false,
          ).pipe(Effect.flip)).failure,
        ).toBe('invariant')
      }),
    )
  })

  test('requires fresh exact reconciliation for equivalent activity witnesses and rejects exact numeric conflicts', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const authority = yield* AuthorityGenerationStore
        const store = yield* ReconciliationStore
        const sql = yield* PgClient.PgClient
        if (authority.readOrInitializeObserveAuthority === undefined)
          return yield* Effect.die('missing native authority initializer')
        const generationHash = hash('equivalent-source-cache-generation')
        const state = yield* authority.readOrInitializeObserveAuthority({ generationHash, maximum: Authority.Observe })
        const cut = yield* ingestReconciliationCut(false, false)
        const sourceEventId = '00000000000000000000000001'
        const refId = '00000000-0000-4000-8000-000000000001'
        const body = JSON.stringify({
          event_id: sourceEventId,
          ref_id: refId,
          account_id: accountId,
          activity_type: 'FEE',
          status: 'executed',
          currency: 'USD',
          net_amount: '-0.02',
          details: { system_date: '2026-08-28' },
        })
        const original = `${body.slice(0, -1)},"exact":9007199254740992.1234567890123456789}`
        yield* sql`INSERT INTO broker_activity_events(
          account_id,source_event_id,transport_event_id,source_event_hash,source_revision,ref_id,
          activity_type,session_id,request_id,received_at,recorded_at,activity_json
        ) VALUES (
          ${accountId},${sourceEventId},${hash('equivalent-source-transport')},${sha256(original)},${'a'.repeat(40)},${refId},
          'FEE','activity-session','activity-request','2026-08-28T14:31:00.000Z','2026-08-28T14:31:00.000Z',${original}
        )`
        const first = yield* reconcileSnapshot(store, { ...cut, reconciledAt: '2026-08-28T14:32:00.000Z' })
        const version = {
          reconciliationId: first.reconciliation.reconciliationId,
          reconciledAt: first.reconciliation.reconciledAt,
          authorityGenerationHash: generationHash,
          authorityVersion: state.version,
        }
        yield* verifyBrokerStateVersion(sql, accountId, version, hash('current-intent'), false)
        const retainConflict = (
          activityJson: string,
          recordedAt: string,
        ) => sql`INSERT INTO broker_activity_source_conflicts(
          account_id,source_event_id,retained_source_event_hash,conflicting_source_event_hash,
          transport_event_id,source_revision,session_id,request_id,received_at,recorded_at,activity_json
        ) VALUES (
          ${accountId},${sourceEventId},${sha256(original)},${sha256(activityJson)},${hash(activityJson)},${'a'.repeat(40)},
          'activity-session','activity-request',${recordedAt}::timestamptz,${recordedAt}::timestamptz,${activityJson}
        )`
        yield* retainConflict(original.replaceAll(',', ',\n '), '2026-08-28T14:33:00.000Z')
        expect(
          Result.isFailure(
            yield* verifyBrokerStateVersion(sql, accountId, version, hash('current-intent'), false).pipe(Effect.result),
          ),
        ).toBe(true)
        const fresh = yield* reconcileSnapshot(store, { ...cut, reconciledAt: '2026-08-28T14:34:00.000Z' })
        const freshVersion = {
          ...version,
          reconciliationId: fresh.reconciliation.reconciliationId,
          reconciledAt: fresh.reconciliation.reconciledAt,
        }
        yield* verifyBrokerStateVersion(sql, accountId, freshVersion, hash('current-intent'), false)
        yield* retainConflict(
          original.replace('9007199254740992.1234567890123456789', '9007199254740992.1234567890123456790'),
          '2026-08-28T14:33:01.000Z',
        )
        expect(
          Result.isFailure(
            yield* verifyBrokerStateVersion(sql, accountId, freshVersion, hash('current-intent'), false).pipe(
              Effect.result,
            ),
          ),
        ).toBe(true)
        expect(
          yield* sql`SELECT source_event_hash,activity_json FROM broker_activity_events WHERE account_id = ${accountId}`,
        ).toEqual([{ source_event_hash: sha256(original), activity_json: original }])
        expect(
          yield* sql`SELECT count(*)::int AS count FROM broker_activity_source_conflicts WHERE account_id = ${accountId}`,
        ).toEqual([{ count: 2 }])
      }),
    )
  })

  test('persists exact and discrepant reconciliation history and never clears a safety restriction implicitly', async () => {
    const generationHash = hash('reconciliation-observe-generation')
    const account = flatAccountEvent()
    const emptyPositionsHash = hash('empty-position-snapshot')
    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const authority = yield* AuthorityGenerationStore
        const reconciliation = yield* ReconciliationStore
        if (authority.readOrInitializeObserveAuthority === undefined || authority.readAuthorityState === undefined) {
          return yield* Effect.die(new Error('live authority persistence is incomplete'))
        }
        yield* authority.readOrInitializeObserveAuthority({ generationHash, maximum: Authority.Observe })
        const baseline = yield* retainBrokerCut(account, positionSnapshot(emptyPositionsHash, []), {
          reconciledAt: '2026-08-28T14:32:00.000Z',
        })
        const exact = yield* reconcileSnapshot(reconciliation, baseline)
        const discrepant = yield* reconcileSnapshot(reconciliation, {
          ...baseline,
          orders: [order()],
          reconciledAt: '2026-08-28T14:33:00.000Z',
        })
        const resolved = yield* reconcileSnapshot(reconciliation, {
          ...baseline,
          reconciledAt: '2026-08-28T14:34:00.000Z',
        })
        const sql = yield* PgClient.PgClient
        const rows = yield* sql<{ status: string }>`
          SELECT status FROM reconciliations ORDER BY reconciled_at, reconciliation_id COLLATE "C"
        `
        const readAuthority = authority.readAuthorityState
        const transactionalAuthority = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* sql.reserve
            return yield* sql.withTransaction(readAuthority)
          }),
        )
        return {
          exact,
          discrepant,
          resolved,
          bindings: yield* reconciliation.bindings(accountId),
          authority: yield* authority.readAuthorityState,
          transactionalAuthority,
          rows,
        }
      }),
    )

    expect(result.exact.reconciliation).toMatchObject({
      accountId,
      status: ReconciliationStatus.Exact,
      discrepancies: [],
    })
    expect(result.discrepant.reconciliation.status).toBe(ReconciliationStatus.Discrepancy)
    expect(result.discrepant.reconciliation.discrepancies).toHaveLength(1)
    expect(result.resolved.reconciliation).toMatchObject({ status: ReconciliationStatus.Exact, discrepancies: [] })
    expect(result.transactionalAuthority).toEqual(result.authority)
    expect(result.bindings).toEqual([])
    expect(result.authority).toMatchObject({
      generationHash,
      maximum: Authority.Observe,
      effective: Authority.Observe,
      kill: KillState.Active,
      reason: `reconciliation discrepancy ${result.discrepant.reconciliation.reconciliationId}`,
      version: 2,
    })
    expect(result.rows).toEqual([
      { status: ReconciliationStatus.Exact },
      { status: ReconciliationStatus.Discrepancy },
      { status: ReconciliationStatus.Exact },
    ])
  })

  test('reconciliation revisions survive equal-size rollback retries and track both sides of filtered updates', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const other = 'other-account'
        const read = (account = accountId) => readReconciliationFingerprints(sql, account)
        const initial = yield* read()
        const initialOther = yield* read(other)
        const insert = (id: string) => sql`INSERT INTO broker_events (
          event_id, schema_version, content_hash, normalized_content_hash, event_kind, broker,
          account_id, source_event_id, source_sequence, occurred_at, observed_at
        ) VALUES (${id}, 'bayn.paper-broker-event.v1', ${id}, ${id}, 'FILL', 'ALPACA', ${accountId},
            ${id}, 1, ${occurredAt}, ${observedAt})`
        // Model a cache warmed by an uncommitted write. These isolated transactions
        // roll back before the deferred broker payload check.
        let rolledBack = ''
        expect(
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* insert(hash('rollback'))
                rolledBack = (yield* read()).fillEventsFp
                return yield* Effect.fail('rollback')
              }),
            )
            .pipe(Effect.flip),
        ).toBe('rollback')
        expect((yield* read()).fillEventsFp).toBe(initial.fillEventsFp)
        expect(
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`ALTER TABLE broker_events DISABLE TRIGGER broker_events_append_only`
                const id = hash('retry')
                yield* insert(id)
                const retry = yield* read()
                expect(retry.fillEventsFp).not.toBe(initial.fillEventsFp)
                expect(retry.fillEventsFp).not.toBe(rolledBack)
                expect((yield* read(other)).fillEventsFp).toBe(initialOther.fillEventsFp)
                yield* sql`UPDATE broker_events SET event_kind = 'ORDER' WHERE event_id = ${id}`
                const removed = yield* read()
                expect(removed.fillEventsFp).not.toBe(retry.fillEventsFp)
                yield* sql`UPDATE broker_events SET event_kind = 'FILL' WHERE event_id = ${id}`
                const restored = yield* read()
                expect(restored.fillEventsFp).not.toBe(removed.fillEventsFp)
                yield* sql`UPDATE broker_events SET account_id = ${other} WHERE event_id = ${id}`
                expect((yield* read()).fillEventsFp).not.toBe(restored.fillEventsFp)
                const moved = yield* read(other)
                expect(moved.fillEventsFp).not.toBe(initialOther.fillEventsFp)
                yield* sql`DELETE FROM broker_events WHERE event_id = ${id}`
                expect((yield* read(other)).fillEventsFp).not.toBe(moved.fillEventsFp)
                return yield* Effect.fail('rollback')
              }),
            )
            .pipe(Effect.flip),
        ).toBe('rollback')
      }),
    )
  })

  test('temporary inventory edits and table truncation cannot reuse a warmed fee fingerprint', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const initial = yield* readReconciliationFingerprints(sql, accountId)
            yield* sql`CREATE TEMP TABLE broker_inventory_debits (quantity_atoms bigint) ON COMMIT DROP`
            const empty = yield* readReconciliationFingerprints(sql, accountId)
            yield* sql`INSERT INTO pg_temp.broker_inventory_debits VALUES (1000)`
            const edited = yield* readReconciliationFingerprints(sql, accountId)
            expect(empty.feesFp).not.toBe(initial.feesFp)
            expect(edited.feesFp).not.toBe(empty.feesFp)
            yield* sql`ALTER TABLE broker_fee_posting_acknowledgements DISABLE TRIGGER broker_fee_posting_acknowledgements_no_truncate`
            yield* sql`TRUNCATE broker_fee_posting_acknowledgements`
            yield* sql`ALTER TABLE broker_fee_posting_acknowledgements ENABLE TRIGGER broker_fee_posting_acknowledgements_no_truncate`
            const cleared = yield* readReconciliationFingerprints(sql, accountId)
            expect(cleared.acksFp).not.toBe(initial.acksFp)
            expect(cleared.intentsFp).toBe(initial.intentsFp)
          }),
        )
      }),
    )
  })

  test('MVCC fingerprint cache preserves byte-for-byte determinism, skips redundant reads, and fails closed on DB or snapshot tampering', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const authority = yield* AuthorityGenerationStore
        const events = yield* BrokerEventStore
        const accounting = yield* FillAccountingStore
        const valuations = yield* ValuationStore
        if (authority.readOrInitializeObserveAuthority === undefined) throw new Error('Missing authority initializer')
        yield* authority.readOrInitializeObserveAuthority({
          generationHash: hash('mvcc-cache-generation'),
          maximum: Authority.Observe,
        })

        const counts = {
          history: 0,
          receipts: 0,
          intents: 0,
          fees: 0,
          settlements: 0,
          durableFills: 0,
          positions: 0,
          bindings: 0,
        }
        const monitored = new Proxy(sql, {
          apply(target, receiver, argumentsList) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
            const text = statement.compile()[0]
            if (text.includes('AS prior_quantity_atoms')) counts.history += 1
            if (text.includes('r.transfer_ids::text[] AS transfer_ids')) counts.receipts += 1
            if (text.includes('FROM intents AS intent')) counts.intents += 1
            if (text.includes('AS cash_match_corrections')) counts.fees += 1
            if (text.includes('rounding_delta_micros::text AS rounding_delta_micros')) counts.settlements += 1
            if (text.includes('fill.source_timestamp')) counts.durableFills += 1
            if (text.includes('WITH fee_matches AS (')) counts.positions += 1
            if (text.includes('SELECT intent_id, client_order_id, symbol, quantity_atoms::text, protection'))
              counts.bindings += 1
            return statement
          },
        })

        const reconciliation = makeReconciliation(monitored, journal(journalControl), config, fence)

        const openingAt = '2026-08-28T14:30:00.000Z'
        const openingBase = flatAccountEvent()
        const openingAccount: AccountSnapshot = { ...openingBase.account, observedAt: openingAt }
        const opening = {
          ...openingBase,
          contentHash: Result.getOrThrow(
            canonicalHashV1Result({ sourceEventId: openingBase.sourceEventId, account: openingAccount }),
          ),
          occurredAt: openingAt,
          observedAt: openingAt,
          account: openingAccount,
        }
        const openingReceipt = yield* events.ingest(opening)
        const buy = fillEvent('cache-buy-1', OrderSide.Buy, '1000000000', '100000000')
        yield* accounting.accountMany([buy])
        const posHash = hash('cache-pos-1')
        const posInput = positionEvent(posHash, buy.fill.symbol, buy.fill.quantityAtoms, '100000000')
        const posReceipt = yield* events.ingestPositions(positionSnapshot(posHash, [posInput]))
        const feeAt = '2026-08-28T14:31:00.000Z'
        const feeActivity: Observed<FeeActivity> = {
          value: {
            accountId,
            activityId: 'cache-fee-1',
            date: '2026-08-28',
            netAmountMicros: '-10000',
          },
          evidence: {
            requestId: 'cache-fee-req',
            status: 200,
            contentHash: hash('cache-fee-req'),
            observedAt: feeAt,
          },
        }
        const postAccount: AccountSnapshot = {
          ...opening.account,
          cashMicros: '899989900',
          equityMicros: '999989900',
          buyingPowerMicros: '899989900',
          observedAt: feeAt,
        }
        const postAccountReceipt = yield* events.ingest({
          ...opening,
          sourceEventId: 'cache-account-after-buy',
          contentHash: Result.getOrThrow(
            canonicalHashV1Result({ sourceEventId: 'cache-account-after-buy', account: postAccount }),
          ),
          occurredAt: feeAt,
          observedAt: feeAt,
          account: postAccount,
        })
        const valuation = yield* valuations.value({
          accountEventId: postAccountReceipt.eventId,
          positionSnapshotId: posReceipt.snapshotId,
        })
        const cut = {
          account: postAccount,
          cashReportingQuantumMicros: '1' as const,
          positions: [posInput.position],
          positionsObservedAt: observedAt,
          positionSnapshotId: posReceipt.snapshotId,
          accountEventId: postAccountReceipt.eventId,
          orders: [],
          ordersObservedAt: observedAt,
          fills: [buy.fill],
          fees: [feeActivity],
          valuation,
          reconciledAt: '2026-08-28T14:32:00.000Z',
          ledgerPostingRequired: false,
        }
        yield* reconciliation.retainCashReporting({
          account: opening.account,
          accountEventId: openingReceipt.eventId,
          cashReportingQuantumMicros: '1',
        })
        yield* reconciliation.retainCashReporting({
          account: postAccount,
          accountEventId: postAccountReceipt.eventId,
          cashReportingQuantumMicros: '1',
        })

        // First reconciliation posts the fee activity; second warms the inline cache; third must be a full warm hit.
        const posted = yield* reconciliation.reconcile(accountId, Effect.succeed(cut))
        expect(posted.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)

        const coldInline = yield* reconciliation.reconcile(accountId, Effect.succeed(cut))
        counts.history = 0
        counts.receipts = 0
        counts.intents = 0
        counts.fees = 0
        counts.settlements = 0
        counts.durableFills = 0
        counts.positions = 0
        const warmInline = yield* reconciliation.reconcile(accountId, Effect.succeed(cut))

        expect({
          ...warmInline.persisted,
          riskContext: {
            ...warmInline.persisted.riskContext,
            authorityObservedAt: coldInline.persisted.riskContext.authorityObservedAt,
          },
        }).toEqual(coldInline.persisted)
        expect(counts.history).toBe(0)
        expect(counts.receipts).toBe(0)
        expect(counts.intents).toBe(0)
        expect(counts.fees).toBe(0)
        expect(counts.settlements).toBe(0)
        expect(counts.durableFills).toBe(0)
        expect(counts.positions).toBe(0)

        // Bindings warm hit returns a defensive copy without re-reading intents rows.
        const firstBindings = yield* reconciliation.bindings(accountId)
        counts.bindings = 0
        const secondBindings = yield* reconciliation.bindings(accountId)
        expect(secondBindings).toEqual(firstBindings)
        expect(counts.bindings).toBe(0)
        expect(secondBindings).not.toBe(firstBindings)

        // Tampered observed fill must fail closed even when DB fingerprints are unchanged.
        const tamperedFillCut = {
          ...cut,
          fills: [{ ...buy.fill, priceAtoms: '100000000001' }],
        }
        expect(
          yield* reconciliation.reconcile(accountId, Effect.succeed(tamperedFillCut)).pipe(Effect.flip),
        ).toMatchObject({ failure: 'invariant' })

        // Tampered observed fee activity (amount, excess key, or omitted) must fail closed on warm cache.
        const tamperedFeeCut = {
          ...cut,
          fees: [{ ...feeActivity, value: { ...feeActivity.value, netAmountMicros: '-10001' } }],
        }
        expect(
          yield* reconciliation.reconcile(accountId, Effect.succeed(tamperedFeeCut)).pipe(Effect.flip),
        ).toMatchObject({ failure: 'invariant' })

        const excessKeyFeeCut = {
          ...cut,
          fees: [
            {
              ...feeActivity,
              value: { ...feeActivity.value, unexpectedField: true } as unknown as FeeActivity,
            },
          ],
        }
        expect(
          yield* reconciliation.reconcile(accountId, Effect.succeed(excessKeyFeeCut)).pipe(Effect.flip),
        ).toMatchObject({ failure: 'invariant' })

        const omittedFeeCut = { ...cut, fees: [] }
        expect(
          yield* reconciliation.reconcile(accountId, Effect.succeed(omittedFeeCut)).pipe(Effect.flip),
        ).toMatchObject({ failure: 'invariant' })

        // Direct DB tampering on broker_events.occurred_at must invalidate fillEventsFp and fail closed for historical fills.
        counts.history = 0
        yield* sql`ALTER TABLE broker_events DISABLE TRIGGER USER`
        yield* sql`UPDATE broker_events SET occurred_at = occurred_at + interval '1 second' WHERE event_kind = 'FILL'`
        yield* sql`ALTER TABLE broker_events ENABLE TRIGGER USER`
        expect(
          yield* reconciliation.reconcile(accountId, Effect.succeed({ ...cut, fills: [] })).pipe(Effect.flip),
        ).toMatchObject({
          failure: 'invariant',
        })
        expect(counts.history).toBe(1)
        // Restore broker_events.occurred_at and verify recovery.
        yield* sql`ALTER TABLE broker_events DISABLE TRIGGER USER`
        yield* sql`UPDATE broker_events SET occurred_at = occurred_at - interval '1 second' WHERE event_kind = 'FILL'`
        yield* sql`ALTER TABLE broker_events ENABLE TRIGGER USER`
        const recoveredAfterEvents = yield* reconciliation.reconcile(accountId, Effect.succeed(cut))
        expect(recoveredAfterEvents.persisted.accountingHash).toBe(coldInline.persisted.accountingHash)

        // Direct DB tampering on accounting_transactions must invalidate txFp and fail closed.
        const [{ content_hash: originalTxHash }] = yield* sql<{ readonly content_hash: string }>`
          SELECT content_hash FROM accounting_transactions WHERE account_id = ${accountId}
        `
        yield* sql`ALTER TABLE accounting_transactions DISABLE TRIGGER USER`
        yield* sql`UPDATE accounting_transactions SET content_hash = ${hash('tampered-tx-hash')} WHERE account_id = ${accountId}`
        yield* sql`ALTER TABLE accounting_transactions ENABLE TRIGGER USER`
        expect(yield* reconciliation.reconcile(accountId, Effect.succeed(cut)).pipe(Effect.flip)).toMatchObject({
          failure: 'invariant',
        })
        yield* sql`ALTER TABLE accounting_transactions DISABLE TRIGGER USER`
        yield* sql`UPDATE accounting_transactions SET content_hash = ${originalTxHash} WHERE account_id = ${accountId}`
        yield* sql`ALTER TABLE accounting_transactions ENABLE TRIGGER USER`
        const recoveredAfterTx = yield* reconciliation.reconcile(accountId, Effect.succeed(cut))
        expect(recoveredAfterTx.persisted.accountingHash).toBe(coldInline.persisted.accountingHash)

        // Direct DB tampering on accounting_receipts must invalidate receiptsFp and fail closed (inexact receipt).
        yield* sql`ALTER TABLE accounting_receipts DISABLE TRIGGER USER`
        yield* sql`UPDATE accounting_receipts SET content_hash = ${hash('tampered-receipt-hash')}`
        yield* sql`ALTER TABLE accounting_receipts ENABLE TRIGGER USER`
        const tamperedReceiptResult = yield* reconciliation.reconcile(accountId, Effect.succeed(cut))
        expect(tamperedReceiptResult.persisted.accountingHash).not.toBe(coldInline.persisted.accountingHash)
        expect(tamperedReceiptResult.persisted.reconciliation.status).toBe(ReconciliationStatus.Discrepancy)
        expect(
          tamperedReceiptResult.persisted.reconciliation.discrepancies.some(
            (d) => d.kind === DiscrepancyKind.Accounting,
          ),
        ).toBe(true)

        // Direct DB tampering on broker_fee_accounting must invalidate feesFp and fail closed.
        yield* sql`ALTER TABLE broker_fee_accounting DISABLE TRIGGER USER`
        yield* sql`UPDATE broker_fee_accounting SET content_hash = ${hash('tampered-fee-hash')} WHERE account_id = ${accountId}`
        yield* sql`ALTER TABLE broker_fee_accounting ENABLE TRIGGER USER`
        expect(yield* reconciliation.reconcile(accountId, Effect.succeed(cut)).pipe(Effect.flip)).toMatchObject({
          failure: 'invariant',
        })
      }),
    )
  })

  test('protection child reconciliation falls back to broker_events when a child order has non-uniform versions', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const authority = yield* AuthorityGenerationStore
        const events = yield* BrokerEventStore
        const valuations = yield* ValuationStore
        if (authority.readOrInitializeObserveAuthority === undefined) throw new Error('Missing authority initializer')
        const generationHash = hash('non-uniform-child-generation')
        yield* authority.readOrInitializeObserveAuthority({
          generationHash,
          maximum: Authority.Observe,
        })

        const intentId = hash('non-uniform-child-intent')
        const protection = {
          _tag: 'Bracket',
          stopPriceMicros: '90000000',
          stopLimitPriceMicros: '89000000',
          profitLimitPriceMicros: '110000000',
        }
        yield* sql`ALTER TABLE intents DISABLE TRIGGER USER`
        yield* sql`
          INSERT INTO intents (
            intent_id, schema_version, authority_generation_hash, strategy_name, cycle_id, decision_hash, policy_hash,
            account_id, client_order_id, symbol, side, order_type, time_in_force, quantity_atoms,
            notional_limit_micros, limit_price_micros, protection, state, created_at, updated_at
          ) VALUES (
            ${intentId}, 'bayn.execution-intent.v5', ${generationHash}, 'jev',
            ${hash('non-uniform-cycle')}, ${hash('non-uniform-decision')}, ${hash('non-uniform-policy')},
            ${accountId}, 'parent-client-nonuniform', 'NVDA', 'BUY', 'LIMIT', 'DAY',
            2000000000, 200000000, 100000000, ${sql.json(protection)}, 'PLANNED', ${occurredAt}, ${occurredAt}
          )
        `
        yield* sql`ALTER TABLE intents ENABLE TRIGGER USER`

        const childBase = {
          ...order(),
          brokerOrderId: 'child-order-nonuniform',
          clientOrderId: 'child-client-nonuniform',
          parentBrokerOrderId: 'parent-order-nonuniform',
          intentId,
          symbol: 'NVDA',
          side: OrderSide.Sell,
          orderType: OrderType.Limit,
          limitPriceMicros: '110000000',
          timeInForce: TimeInForce.Day,
          status: OrderStatus.New,
        }
        const firstVersion = { ...childBase, quantityAtoms: '1000000000' }
        const secondVersion = { ...childBase, quantityAtoms: '2000000000' }
        yield* events.ingest(versionedOrderEvent('2026-08-28T14:30:58.000000000Z', firstVersion))
        yield* events.ingest(versionedOrderEvent('2026-08-28T14:30:59.000000000Z', secondVersion))

        const opening = flatAccountEvent()
        const openingReceipt = yield* events.ingest(opening)
        const emptyPosHash = hash('non-uniform-empty-pos')
        const posReceipt = yield* events.ingestPositions(positionSnapshot(emptyPosHash, []))
        const valuation = yield* valuations.value({
          accountEventId: openingReceipt.eventId,
          positionSnapshotId: posReceipt.snapshotId,
        })
        const cut = {
          account: opening.account,
          cashReportingQuantumMicros: '1' as const,
          positions: [],
          positionsObservedAt: observedAt,
          positionSnapshotId: posReceipt.snapshotId,
          accountEventId: openingReceipt.eventId,
          orders: [secondVersion],
          ordersObservedAt: observedAt,
          fills: [],
          fees: [],
          valuation,
          reconciledAt: '2026-08-28T14:32:00.000Z',
          ledgerPostingRequired: false,
        }

        let childQueryCount = 0
        const monitored = new Proxy(sql, {
          apply(target, receiver, argumentsList) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
            if (statement.compile()[0].includes('WITH child_orders AS (')) childQueryCount += 1
            return statement
          },
        })
        const reconciliation = makeReconciliation(monitored, journal(journalControl), config, fence)

        const first = yield* reconciliation.reconcile(accountId, Effect.succeed(cut))
        // The latest source_sequence has quantityAtoms='2000000000', matching cut.orders[0], so reconciliation is EXACT.
        expect(first.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(childQueryCount).toBe(1)

        // Because the child order is non-uniform, children cache must not short-circuit across subsequent reconciliations.
        const second = yield* reconciliation.reconcile(accountId, Effect.succeed(cut))
        expect(second.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(childQueryCount).toBe(2)

        // Passing the stale quantity ('1000000000') in the broker snapshot must trigger an order discrepancy.
        const staleCut = { ...cut, orders: [firstVersion] }
        const stale = yield* reconciliation.reconcile(accountId, Effect.succeed(staleCut))
        expect(stale.persisted.reconciliation.status).toBe(ReconciliationStatus.Discrepancy)
        expect(stale.persisted.reconciliation.discrepancies.some((d) => d.kind === DiscrepancyKind.Order)).toBe(true)
      }),
    )
  })

  test('completeHistory fast path (>=32 inputs) verifies via MVCC cache and fails closed on tampering', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const accounting = yield* FillAccountingStore

        const queriesSeen: string[] = []
        const monitoredSql = new Proxy(sql, {
          apply(target, receiver, argumentsList) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
            queriesSeen.push(statement.compile()[0])
            return statement
          },
        })
        const interpreter = makeBrokerEventInterpreter(monitoredSql, fence)

        const orders = Array.from({ length: 20 }, (_, index) => {
          const ts = `2026-08-28T14:30:${String(index).padStart(2, '0')}.123456789Z`
          const observed = {
            ...order(),
            brokerOrderId: `bulk-order-${index}`,
            clientOrderId: `bulk-client-${index}`,
          }
          return versionedOrderEvent(ts, observed)
        })
        const fills = Array.from({ length: 20 }, (_, index) =>
          fillEvent(`bulk-fill-${String(index).padStart(2, '0')}`, OrderSide.Buy, '1000000000', '100000000'),
        )

        for (const item of orders) yield* interpreter.ingest(item)
        for (const item of fills) {
          yield* interpreter.ingest(item)
          yield* accounting.accountMany([item])
        }

        const steadyBatch = [...orders, ...fills]
        const expectedAll = new Set(steadyBatch.map((item) => item.sourceEventId))

        // Cold >=32 batch runs unified steady-state query once (no lateral lookup fallback) and warms MVCC cache.
        queriesSeen.length = 0
        const cold = yield* interpreter.completeHistory(steadyBatch)
        expect(cold).toEqual(expectedAll)
        expect(queriesSeen.some((q) => q.includes('WITH inp_orders AS MATERIALIZED'))).toBe(true)
        expect(queriesSeen.some((q) => q.includes('CROSS JOIN LATERAL') && q.includes('AS latest'))).toBe(false)

        // Warm >=32 steady-state batch verifies via 1 MVCC fingerprint query with zero history scans.
        queriesSeen.length = 0
        const warm = yield* interpreter.completeHistory(steadyBatch)
        expect(warm).toEqual(expectedAll)
        expect(queriesSeen.some((q) => q.includes('AS tables_fp'))).toBe(true)
        expect(queriesSeen.some((q) => q.includes('WITH inp_orders AS MATERIALIZED'))).toBe(false)
        expect(queriesSeen.some((q) => q.includes('CROSS JOIN LATERAL') && q.includes('AS latest'))).toBe(false)

        // Warm batch + 1 unpersisted order + 1 unpersisted fill reuses MVCC cache for 40 and falls back only for 2.
        const pendingOrder = versionedOrderEvent('2026-08-28T14:30:55.000000000Z', {
          ...order(),
          brokerOrderId: 'bulk-order-pending',
          clientOrderId: 'bulk-client-pending',
        })
        const pendingFill = fillEvent('bulk-fill-pending', OrderSide.Buy, '1000000000', '100000000')
        queriesSeen.length = 0
        const withPending = yield* interpreter.completeHistory([...steadyBatch, pendingOrder, pendingFill])
        expect(withPending).toEqual(expectedAll)
        expect(queriesSeen.some((q) => q.includes('AS tables_fp'))).toBe(true)
        expect(queriesSeen.some((q) => q.includes('CROSS JOIN LATERAL') && q.includes('AS latest'))).toBe(true)

        // Ingesting pendingOrder invalidates cache; next call picks it up immediately.
        yield* interpreter.ingest(pendingOrder)
        const afterIngest = yield* interpreter.completeHistory([...steadyBatch, pendingOrder])
        expect(afterIngest.has(pendingOrder.sourceEventId)).toBe(true)
        expect(afterIngest.size).toBe(41)

        // Precision-equivalent REST timestamp (truncated nanos) in a >=32 batch is still recognized as complete.
        const firstOrder = orders[0]
        if (firstOrder === undefined) throw new Error('missing fixture order')
        const restMicrosOrder = versionedOrderEvent('2026-08-28T14:30:00.123456Z', firstOrder.order)
        const withRestEquivalent = yield* interpreter.completeHistory([restMicrosOrder, ...orders.slice(1), ...fills])
        expect(withRestEquivalent.has(restMicrosOrder.sourceEventId)).toBe(true)
        expect(withRestEquivalent.size).toBe(40)

        // Stale superseded order in a >=32 batch must fail closed with conflict.
        const staleOrder = versionedOrderEvent('2026-08-28T14:29:00.000000000Z', firstOrder.order)
        const superseded = yield* interpreter
          .completeHistory([staleOrder, ...orders.slice(1), ...fills])
          .pipe(Effect.flip)
        expect(superseded).toMatchObject({ failure: 'conflict' })

        // Out-of-band DB tampering (deleting an accounting receipt) must invalidate MVCC cache and exclude that fill.
        const targetFill = fills[0]
        if (targetFill === undefined) throw new Error('missing fixture fill')
        // Warm cache first on steadyBatch.
        expect(yield* interpreter.completeHistory(steadyBatch)).toEqual(expectedAll)
        yield* sql`ALTER TABLE accounting_receipts DISABLE TRIGGER USER`
        yield* sql`
          DELETE FROM accounting_receipts
          WHERE broker_event_id = (
            SELECT event_id FROM broker_events WHERE source_event_id = ${targetFill.sourceEventId}
          )
        `
        yield* sql`ALTER TABLE accounting_receipts ENABLE TRIGGER USER`
        const afterReceiptDelete = yield* interpreter.completeHistory(steadyBatch)
        expect(afterReceiptDelete.has(targetFill.sourceEventId)).toBe(false)
        expect(afterReceiptDelete.size).toBe(39)
      }),
    )
  })

  test('cold history checks order versions in one input scan and keeps missing orders incomplete', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const queries: Statement<Record<string, unknown>>[] = []
        const monitored = new Proxy(sql, {
          apply(target, receiver, args) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
            if (statement.compile()[0].includes('WITH inp_orders')) queries.push(statement)
            return statement
          },
        })
        const history = Array.from({ length: 32 }, (_, index) =>
          versionedOrderEvent('2026-08-28T14:30:01.123456789Z', {
            ...order(),
            brokerOrderId: `cold-order-${index}`,
            clientOrderId: `cold-client-${index}`,
          }),
        )
        const retained = history[0]
        if (retained === undefined) throw new Error('missing fixture order')
        const earlier = versionedOrderEvent('2026-08-28T14:30:00.123456789Z', retained.order)
        const events = makeBrokerEventInterpreter(monitored, fence)
        yield* events.ingest(earlier)
        yield* events.ingest(retained)
        expect(yield* events.completeHistory(history)).toEqual(new Set([retained.sourceEventId]))

        // A second input scan let PostgreSQL join the batch to its own aggregate in a quadratic loop.
        const query = queries[0]
        if (query === undefined) throw new Error('missing bulk history query')
        const [text, parameters] = query.compile()
        const plan = yield* sql.unsafe(`EXPLAIN (FORMAT JSON) ${text}`, parameters)
        expect(JSON.stringify(plan).match(/"CTE Name":"inp_orders"/g)).toHaveLength(1)

        const cold = makeBrokerEventInterpreter(sql, fence)
        const stale = yield* cold.completeHistory([earlier, ...history.slice(1)]).pipe(Effect.flip)
        expect(stale).toMatchObject({ failure: 'conflict' })
      }),
    )
  })

  test('completeHistory caches precision-equivalent REST orders across ACCOUNT appends and rejects payload tampering', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const accounting = yield* FillAccountingStore

        const queriesSeen: string[] = []
        const monitoredSql = new Proxy(sql, {
          apply(target, receiver, argumentsList) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
            queriesSeen.push(statement.compile()[0])
            return statement
          },
        })
        const interpreter = makeBrokerEventInterpreter(monitoredSql, fence)

        const wsOrders = Array.from({ length: 20 }, (_, index) => {
          const ts = `2026-08-28T14:30:${String(index).padStart(2, '0')}.123456789Z`
          const observed = {
            ...order(),
            brokerOrderId: `ws-order-${index}`,
            clientOrderId: `ws-client-${index}`,
          }
          return versionedOrderEvent(ts, observed)
        })
        const restOrders = wsOrders.map((wsOrder, index) =>
          versionedOrderEvent(`2026-08-28T14:30:${String(index).padStart(2, '0')}.123456Z`, wsOrder.order),
        )
        const fills = Array.from({ length: 20 }, (_, index) =>
          fillEvent(`ws-fill-${String(index).padStart(2, '0')}`, OrderSide.Buy, '1000000000', '100000000'),
        )

        for (const item of wsOrders) yield* interpreter.ingest(item)
        for (const item of fills) {
          yield* interpreter.ingest(item)
          yield* accounting.accountMany([item])
        }

        const restBatch = [...restOrders, ...fills]
        const expectedRestAll = new Set(restBatch.map((item) => item.sourceEventId))

        // Cold batch with 100% REST microsecond orders populates MVCC cache after verifying equivalents.
        queriesSeen.length = 0
        const cold = yield* interpreter.completeHistory(restBatch)
        expect(cold).toEqual(expectedRestAll)
        expect(queriesSeen.some((q) => q.includes('WITH inp_orders AS MATERIALIZED'))).toBe(true)
        expect(queriesSeen.some((q) => q.includes('CROSS JOIN LATERAL') && q.includes('AS latest'))).toBe(true)

        // Normal ACCOUNT snapshot appends must not invalidate the history MVCC fingerprint.
        yield* interpreter.ingest(accountEvent('account:steady-tick-1'))

        // Warm batch hits MVCC fingerprint cache with zero full-history scans or lateral order lookups.
        queriesSeen.length = 0
        const warm = yield* interpreter.completeHistory(restBatch)
        expect(warm).toEqual(expectedRestAll)
        expect(queriesSeen.some((q) => q.includes('AS tables_fp'))).toBe(true)
        expect(queriesSeen.some((q) => q.includes('WITH inp_orders AS MATERIALIZED'))).toBe(false)
        expect(queriesSeen.some((q) => q.includes('CROSS JOIN LATERAL') && q.includes('AS latest'))).toBe(false)

        // Forged order payload keeping the cached sourceEventId/contentHash/sourceTimestamp must bypass cache and fail closed.
        const firstRest = restOrders[0]!
        const tamperedOrder: Extract<BrokerEventInput, { readonly _tag: 'Order' }> = {
          ...firstRest,
          order: { ...firstRest.order, filledQuantityAtoms: '500000000' },
        }
        const tamperedFailure = yield* interpreter
          .completeHistory([tamperedOrder, ...restOrders.slice(1), ...fills])
          .pipe(Effect.flip)
        expect(tamperedFailure).toMatchObject({ failure: 'conflict' })

        // Re-warm cache, then tamper with broker_events by inserting a conflicting ACCOUNT row under the REST sourceEventId.
        expect(yield* interpreter.completeHistory(restBatch)).toEqual(expectedRestAll)
        yield* interpreter.ingest(accountEvent(firstRest.sourceEventId))
        const conflictFailure = yield* interpreter.completeHistory(restBatch).pipe(Effect.flip)
        expect(conflictFailure).toMatchObject({ failure: 'conflict' })
      }),
    )
  })

  test('completeHistory caches REST replays when both microsecond REST and nanosecond WS order versions are stored', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const accounting = yield* FillAccountingStore

        const queriesSeen: string[] = []
        const monitoredSql = new Proxy(sql, {
          apply(target, receiver, argumentsList) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
            queriesSeen.push(statement.compile()[0])
            return statement
          },
        })
        const interpreter = makeBrokerEventInterpreter(monitoredSql, fence)

        const restOrders = Array.from({ length: 36 }, (_, index) => {
          const ts = `2026-08-28T14:30:${String(index).padStart(2, '0')}.123456Z`
          const observed = {
            ...order(),
            brokerOrderId: `dual-ver-order-${index}`,
            clientOrderId: `dual-ver-client-${index}`,
          }
          return versionedOrderEvent(ts, observed)
        })
        const wsOrders = restOrders.map((restOrder, index) =>
          versionedOrderEvent(`2026-08-28T14:30:${String(index).padStart(2, '0')}.123456789Z`, restOrder.order),
        )
        const fills = Array.from({ length: 4 }, (_, index) =>
          fillEvent(`dual-ver-fill-${String(index).padStart(2, '0')}`, OrderSide.Buy, '1000000000', '100000000'),
        )

        // Persist REST microsecond rows first, then newer nanosecond WS rows (matching live production).
        for (const item of restOrders) yield* interpreter.ingest(item)
        for (const item of wsOrders) yield* interpreter.ingest(item)
        for (const item of fills) {
          yield* interpreter.ingest(item)
          yield* accounting.accountMany([item])
        }

        const restBatch = [...restOrders, ...fills]
        const expectedAll = new Set(restBatch.map((item) => item.sourceEventId))

        // Cold batch verifies all 36 RetainEquivalentOrderVersion replays and populates the cache.
        queriesSeen.length = 0
        expect(yield* interpreter.completeHistory(restBatch)).toEqual(expectedAll)
        expect(queriesSeen.some((q) => q.includes('WITH inp_orders AS MATERIALIZED'))).toBe(true)

        // Normal ACCOUNT snapshot append must not invalidate the revision cache.
        yield* interpreter.ingest(accountEvent('account:dual-ver-tick-1'))

        // Warm batch hits the O(1) trigger-backed revision check with zero history scans or lateral lookups.
        queriesSeen.length = 0
        expect(yield* interpreter.completeHistory(restBatch)).toEqual(expectedAll)
        expect(queriesSeen.some((q) => q.includes('AS tables_fp'))).toBe(true)
        expect(queriesSeen.some((q) => q.includes('reconciliation_account_revisions'))).toBe(true)
        expect(queriesSeen.some((q) => q.includes('WITH inp_orders AS MATERIALIZED'))).toBe(false)
        expect(queriesSeen.some((q) => q.includes('CROSS JOIN LATERAL') && q.includes('AS latest'))).toBe(false)

        // Tampering with an order payload under the cached sourceEventId still fails closed.
        const firstRest = restOrders[0]!
        const tampered: Extract<BrokerEventInput, { readonly _tag: 'Order' }> = {
          ...firstRest,
          order: { ...firstRest.order, filledQuantityAtoms: '500000000' },
        }
        const failure = yield* interpreter
          .completeHistory([tampered, ...restOrders.slice(1), ...fills])
          .pipe(Effect.flip)
        expect(failure).toMatchObject({ failure: 'conflict' })
      }),
    )
  })

  const makeTrackedReconciliationRuntime = (
    runtimeConfig: RuntimeConfig,
    applicationName: string,
    maxConnections: number,
  ) => {
    let checkedOut = 0
    const trackedPostgres = Layer.effect(
      PgClient.PgClient,
      Effect.map(PgClient.PgClient, (sql) => {
        const reserve = sql.reserve.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              checkedOut += 1
            }).pipe(
              Effect.andThen(
                Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    checkedOut -= 1
                  }),
                ),
              ),
            ),
          ),
        )
        return new Proxy(sql, {
          get(target, property, receiver) {
            return property === 'reserve' ? reserve : Reflect.get(target, property, receiver)
          },
        })
      }),
    ).pipe(
      Layer.provide(PostgresClientLive(runtimeConfig, { maxConnections, applicationName })),
      Layer.provide(NodeServices.layer),
    )
    const managed = ManagedRuntime.make(
      ExecutionStoreLive(runtimeConfig).pipe(
        Layer.provideMerge(WriterFenceLive),
        Layer.provideMerge(Layer.succeed(Journal, journal(journalControl))),
        Layer.provideMerge(trackedPostgres),
      ),
    )
    return { managed, checkedOut: () => checkedOut }
  }

  const tracePreparationContention = (onBackoffStart?: () => void) => {
    let commits = 0
    let rollbacks = 0
    let backoffSpans = 0
    const tracer = Tracer.make({
      span(options) {
        if (options.name === 'bayn.postgres.commit') commits += 1
        if (options.name === 'bayn.postgres.rollback') rollbacks += 1
        if (options.name === 'bayn.reconciliation.preparation-contention-backoff') {
          backoffSpans += 1
          onBackoffStart?.()
        }
        return new Tracer.NativeSpan(options)
      },
    })
    return { tracer, counts: () => ({ commits, rollbacks, backoffSpans }) }
  }

  const withContendedReconciliation = async (
    label: string,
    releaseOnBackoff: boolean,
    run: (context: {
      readonly primaryAppName: string
      readonly primary: ReturnType<typeof makeTrackedReconciliationRuntime>
      readonly contender: ReturnType<typeof makeTrackedReconciliationRuntime>
      readonly backoffStarted: Deferred.Deferred<void>
      readonly releaseHolder: () => Promise<void>
      readonly trace: ReturnType<typeof tracePreparationContention>
      readonly checkedOutAtBackoffStart: () => number
      readonly ingestCalls: () => number
      readonly reconcile: () => Effect.Effect<
        Effect.Success<ReturnType<ReconciliationStoreShape['reconcile']>>,
        Effect.Error<ReturnType<ReconciliationStoreShape['reconcile']>>,
        ReconciliationStore | BrokerEventStore | ValuationStore
      >
    }) => Promise<void>,
  ) => {
    const primaryAppName = `bayn-reconcile-${label}-primary`
    const primary = makeTrackedReconciliationRuntime(config, primaryAppName, 1)
    const contender = makeTrackedReconciliationRuntime(config, `bayn-reconcile-${label}-contender`, 2)
    const contenderAcquired = await Effect.runPromise(Deferred.make<void>())
    const backoffStarted = await Effect.runPromise(Deferred.make<void>())
    const releaseContender = await Effect.runPromise(Deferred.make<void>())
    let checkedOutAtBackoffStart = -1
    let ingestCalls = 0
    const trace = tracePreparationContention(() => {
      checkedOutAtBackoffStart = primary.checkedOut()
      Effect.runSync(Deferred.succeed(backoffStarted, undefined))
    })
    const holder = contender.managed.runPromise(
      Effect.flatMap(WriterFence, (fence) =>
        fence.transaction(
          Deferred.succeed(contenderAcquired, undefined).pipe(
            Effect.andThen(Deferred.await(releaseOnBackoff ? backoffStarted : releaseContender)),
          ),
        ),
      ),
    )
    const releaseHolder = async () => {
      await Effect.runPromise(Deferred.succeed(releaseContender, undefined))
      await Effect.runPromise(Deferred.succeed(backoffStarted, undefined))
      await holder
    }
    try {
      await Effect.runPromise(Deferred.await(contenderAcquired))
      await run({
        primaryAppName,
        primary,
        contender,
        backoffStarted,
        releaseHolder,
        trace,
        checkedOutAtBackoffStart: () => checkedOutAtBackoffStart,
        ingestCalls: () => ingestCalls,
        reconcile: () =>
          Effect.flatMap(ReconciliationStore, (store) =>
            store.reconcile(
              accountId,
              Effect.sync(() => {
                ingestCalls += 1
              }).pipe(Effect.andThen(ingestReconciliationCut(false, false))),
            ),
          ).pipe(Effect.provideService(Tracer.Tracer, trace.tracer)),
      })
    } finally {
      await releaseHolder()
      await primary.managed.dispose()
      await contender.managed.dispose()
    }
  }

  test('recovers from momentary writer-fence contention across two independent connections with one exact effect', async () => {
    await withContendedReconciliation('release', true, async (ctx) => {
      const result = await ctx.primary.managed.runPromise(ctx.reconcile())
      await ctx.releaseHolder()

      expect(result.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
      expect(ctx.ingestCalls()).toBe(1)
      expect(ctx.checkedOutAtBackoffStart()).toBe(0)
      expect(ctx.primary.checkedOut()).toBe(0)
      expect(ctx.trace.counts()).toEqual({ commits: 2, rollbacks: 1, backoffSpans: 1 })
      expect(await ctx.primary.managed.runPromise(committedPreparationCounts)).toEqual([[1, 1, 1, 0, 1, 1]])
      await ctx.contender.managed.runPromise(Effect.flatMap(WriterFence, (fence) => fence.check))
    })
  })

  test('releases its pooled connection and transaction during backoff and fails closed on a persistent writer holder', async () => {
    await withContendedReconciliation('persistent', false, async (ctx) => {
      const reconciliationRun = ctx.primary.managed.runPromiseExit(ctx.reconcile())
      await Effect.runPromise(Deferred.await(ctx.backoffStarted))
      expect(ctx.checkedOutAtBackoffStart()).toBe(0)
      // Verify the 1-connection pool is free and PostgreSQL holds no open transaction during backoff.
      const [probe, idleInTransaction] = await Promise.all([
        ctx.primary.managed.runPromise(Effect.flatMap(PgClient.PgClient, (sql) => sql<{ ok: number }>`SELECT 1 AS ok`)),
        ctx.contender.managed.runPromise(
          Effect.flatMap(
            PgClient.PgClient,
            (sql) => sql<{ count: number }>`
              SELECT count(*)::integer AS count
              FROM pg_stat_activity
              WHERE datname = current_database()
                AND application_name = ${ctx.primaryAppName}
                AND state = 'idle in transaction'
            `,
          ),
        ),
      ])
      expect(probe).toEqual([{ ok: 1 }])
      expect(idleInTransaction).toEqual([{ count: 0 }])

      const exit = await reconciliationRun
      await ctx.releaseHolder()

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause)
        expect(error).toBeInstanceOf(ExecutionStoreError)
        expect(error).toMatchObject({
          operation: 'reconciliation',
          failure: 'query',
          cause: {
            _tag: 'ReconciliationStoreError',
            operation: 'reconcile',
            failure: 'preparation-contention',
            cause: {
              _tag: 'WriterFenceError',
              failure: 'busy',
              operation: 'transaction',
              message: 'another PostgreSQL transaction owns the execution writer fence',
            },
          },
        })
      }
      expect(ctx.ingestCalls()).toBe(0)
      expect(ctx.primary.checkedOut()).toBe(0)
      expect(ctx.trace.counts()).toEqual({ commits: 0, rollbacks: 2, backoffSpans: 1 })
      expect(await ctx.primary.managed.runPromise(committedPreparationCounts)).toEqual([[0, 0, 0, 0, 0, 0]])

      const recovered = await ctx.primary.managed.runPromise(
        Effect.flatMap(ReconciliationStore, (store) =>
          store.reconcile(accountId, ingestReconciliationCut(false, false)),
        ),
      )
      expect(recovered.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
      expect(await ctx.primary.managed.runPromise(committedPreparationCounts)).toEqual([[1, 1, 1, 0, 1, 1]])
    })
  })

  test('cancels cleanly during preparation contention backoff without starting a second attempt or leaking connections', async () => {
    await withContendedReconciliation('cancel', false, async (ctx) => {
      const exit = await ctx.primary.managed.runPromise(
        Effect.gen(function* () {
          const running = yield* ctx.reconcile().pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(ctx.backoffStarted).pipe(Effect.raceFirst(Fiber.join(running)))
          yield* Fiber.interrupt(running)
          return yield* Fiber.await(running)
        }),
      )
      await ctx.releaseHolder()

      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      expect(ctx.ingestCalls()).toBe(0)
      expect(ctx.primary.checkedOut()).toBe(0)
      expect(ctx.trace.counts()).toEqual({ commits: 0, rollbacks: 1, backoffSpans: 1 })
      expect(await ctx.primary.managed.runPromise(committedPreparationCounts)).toEqual([[0, 0, 0, 0, 0, 0]])
      await ctx.contender.managed.runPromise(Effect.flatMap(WriterFence, (fence) => fence.check))
      const afterCancel = await ctx.primary.managed.runPromise(
        Effect.flatMap(ReconciliationStore, (store) =>
          store.reconcile(accountId, ingestReconciliationCut(false, false)),
        ),
      )
      expect(afterCancel.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
    })
  })

  test('rejects reconciliation inside an existing PostgreSQL transaction before acquiring the fence or backing off', async () => {
    const trace = tracePreparationContention()
    let ingestCalls = 0
    const results = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const reconciliation = makeReconciliation(sql, journal(journalControl), config, fence)
        const ingest = Effect.sync(() => {
          ingestCalls += 1
        }).pipe(Effect.andThen(ingestReconciliationCut(false, false)))
        return [
          yield* sql.withTransaction(reconciliation.reconcile(accountId, ingest)).pipe(Effect.flip),
          yield* fence.transaction(reconciliation.reconcile(accountId, ingest)).pipe(Effect.flip),
        ]
      }).pipe(Effect.provideService(Tracer.Tracer, trace.tracer)),
    )

    for (const failure of results) {
      expect(failure).toBeInstanceOf(ReconciliationStoreError)
      expect(failure).toMatchObject({
        operation: 'reconcile',
        failure: 'invariant',
        message: 'Broker fee plans must commit independently before ledger posting',
      })
    }
    expect(ingestCalls).toBe(0)
    expect(trace.counts().backoffSpans).toBe(0)
    expect(await runtime.runPromise(committedPreparationCounts)).toEqual([[0, 0, 0, 0, 0, 0]])
  })

  test('never retries after a preparation write runs, including synthetic inner busy and distinct SQL errors', async () => {
    const trace = tracePreparationContention()
    let syntheticCalls = 0
    let sqlErrorCalls = 0
    const syntheticInnerBusy = new WriterFenceError({
      failure: 'busy',
      operation: 'transaction',
      message: 'competing synthetic busy from inside preparation',
    })

    const { syntheticFailure, distinctSqlFailure } = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const events = yield* BrokerEventStore
        const reconciliation = makeReconciliation(sql, journal(journalControl), config, fence)

        const syntheticFailure = yield* reconciliation
          .reconcile(
            accountId,
            Effect.gen(function* () {
              syntheticCalls += 1
              yield* events.ingest(accountEvent('synthetic-inner-busy-write'))
              return yield* syntheticInnerBusy
            }),
          )
          .pipe(Effect.flip)

        const distinctSqlFailure = yield* reconciliation
          .reconcile(
            accountId,
            Effect.gen(function* () {
              sqlErrorCalls += 1
              yield* events.ingest(accountEvent('distinct-sql-error-write'))
              yield* sql`SELECT 1 / 0`
              return yield* ingestReconciliationCut(false, false)
            }),
          )
          .pipe(Effect.flip)

        return { syntheticFailure, distinctSqlFailure }
      }).pipe(Effect.provideService(Tracer.Tracer, trace.tracer)),
    )

    expect(syntheticFailure).toBeInstanceOf(ReconciliationStoreError)
    expect(syntheticFailure).toMatchObject({
      operation: 'reconcile',
      failure: 'query',
      message: 'Reconciliation preparation transaction failed',
      cause: syntheticInnerBusy,
    })
    expect(distinctSqlFailure).toMatchObject({ _tag: 'SqlError' })
    expect(syntheticCalls).toBe(1)
    expect(sqlErrorCalls).toBe(1)
    expect(trace.counts()).toEqual({ commits: 0, rollbacks: 2, backoffSpans: 0 })
    expect(await runtime.runPromise(committedPreparationCounts)).toEqual([[0, 0, 0, 0, 0, 0]])

    const clean = await runtime.runPromise(
      Effect.flatMap(ReconciliationStore, (store) => store.reconcile(accountId, ingestReconciliationCut(false, false))),
    )
    expect(clean.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
    expect(await runtime.runPromise(committedPreparationCounts)).toEqual([[1, 1, 1, 0, 1, 1]])
  })

  test('V60 reentry uses precise PostgreSQL fills and late fees after a runtime restart', async () => {
    const initialAt = '2026-09-04T13:29:00.000Z'
    const seenAt = '2026-09-04T15:01:00.100Z'
    const feeAt = '2026-09-04T15:02:00.500Z'
    const opening = 100_000_000_000n
    const execution = (
      activityId: string,
      symbol: string,
      side: AlpacaOrderSide,
      shares: bigint,
      priceMicros: bigint,
      transactionTime: string,
    ) => {
      const { snapshot } = observedBrokerSnapshotFixture(accountId, seenAt, transactionTime)
      const order = snapshot.history.orders.rows[0]!
      const brokerOrderId = activityId.startsWith('qqq-') && side === AlpacaOrderSide.Sell ? 'qqq-exit' : activityId
      return Result.getOrThrow(
        fillObservation(
          {
            accountId,
            activityId,
            brokerOrderId,
            symbol,
            side,
            transactionTime,
            quantityAtoms: String(shares * quantityScale),
            priceAtoms: String(priceMicros * 1000n),
          },
          { ...order.value, symbol, side, brokerOrderId, clientOrderId: 'client-' + brokerOrderId },
          order.evidence,
        ),
      )
    }
    const events = [
      execution('nvda-open', 'NVDA', AlpacaOrderSide.Buy, 100n, 100_000_000n, '2026-09-04T14:58:38.999020123Z'),
      execution('nvda-close', 'NVDA', AlpacaOrderSide.Sell, 100n, 100_010_000n, '2026-09-04T14:58:39.000000777Z'),
      execution('smh-open', 'SMH', AlpacaOrderSide.Buy, 100n, 100_000_000n, '2026-09-04T14:59:00.000000000Z'),
      execution('smh-close', 'SMH', AlpacaOrderSide.Sell, 100n, 99_900_000n, '2026-09-04T14:59:39.000000000Z'),
      execution('qqq-open', 'QQQ', AlpacaOrderSide.Buy, 100n, 100_000_000n, '2026-09-04T15:00:02.001001111Z'),
      execution('qqq-partial', 'QQQ', AlpacaOrderSide.Sell, 40n, 99_900_000n, '2026-09-04T15:00:02.001002222Z'),
      execution('qqq-close', 'QQQ', AlpacaOrderSide.Sell, 60n, 99_900_000n, '2026-09-04T15:00:03.000000000Z'),
    ]
    const passAt = (at: string, cash: bigint, withFee: boolean) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const store = yield* ReconciliationStore
          const openingCut = at === initialAt
          if (openingCut) yield* overnightGrant(config, initialAt)
          if (at === seenAt) {
            const accounting = yield* FillAccountingStore
            const receipts = yield* accounting.accountMany(events)
            expect(receipts).toHaveLength(events.length)
            expect(new Set(receipts.map((receipt) => receipt.brokerEventId)).size).toBe(events.length)
          }
          const sourceEventId = 'reentry-' + at
          const account = {
            ...flatAccountEvent().account,
            observedAt: at,
            cashMicros: String(cash),
            equityMicros: String(cash),
            buyingPowerMicros: String(cash * 4n),
          }
          const fee = {
            value: { accountId, activityId: 'session-fee', date: '2026-09-04', netAmountMicros: '-2000000' },
            evidence: { requestId: 'fees', contentHash: hash('fees'), status: 200, observedAt: at },
          }
          const cut = yield* store.reconcile(
            accountId,
            retainBrokerCut(
              {
                ...flatAccountEvent(),
                sourceEventId,
                account,
                observedAt: at,
                occurredAt: at,
                contentHash: Result.getOrThrow(canonicalHashV1Result({ sourceEventId, account })),
              },
              {
                accountId,
                sourceHash: hash(sourceEventId),
                observedAt: at,
                positions: [],
              },
              {
                fills: openingCut ? [] : events.map(({ fill }) => fill).reverse(),
                fees: withFee ? [fee] : [],
              },
            ).pipe(Effect.map((snapshot) => ({ ...snapshot, ledgerPostingRequired: at === seenAt }))),
          )
          expect(cut.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
          expect(cut.persisted.metrics.accountingExact).toBe(true)
          return buildReconciliationPass(cut, [])
        }),
      )

    await passAt(initialAt, opening, false)
    const reconciled = await passAt(seenAt, opening - 19_000_000n, false)
    expect(reconciled.sessionClosedRoundTripsError).toBeUndefined()
    expect(reconciled.sessionClosedRoundTrips?.map(({ symbol, closedAt }) => [symbol, closedAt])).toEqual([
      ['NVDA', events[1]!.sourceTimestamp],
      ['QQQ', events[6]!.sourceTimestamp],
      ['SMH', events[3]!.sourceTimestamp],
    ])
    const returns: Readonly<Record<string, number>> = { SMH: 140, NVDA: 115, INTC: 70, QQQ: 45 }
    const featureFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true, xenonTripleRisk: true })
    const market = { shortAllowed: false, retFor: (symbol: string) => returns[symbol] ?? 10 }
    const requests = (pass: typeof reconciled, minute: number) => {
      const fixture = makeObservedEntryFixture({ ...market, minute, brokerState: pass.brokerState })
      return prepareObservedBatchRequests(fixture, { ...pass, featureFlags })
    }
    // At 15:01:01Z both leaders would be requested, 82s after SMH and 58s after QQQ closed.
    const baseline = prepareObservedBatchRequests(makeObservedEntryFixture({ ...market, minute: 90 }), { featureFlags })
    expect(baseline.requestedSymbols).toContain('SMH')
    expect(baseline.requestedSymbols).toContain('QQQ')
    const original = requests(reconciled, 90)
    expect(original.requestedSymbols).toContain('NVDA')
    expect(original.requestedSymbols).not.toContain('QQQ')
    expect(original.requestedSymbols).not.toContain('SMH')

    const withFee = await passAt(feeAt, opening - 21_000_000n, true)
    const updated = requests(withFee, 91)
    expect(updated.requestedSymbols).toContain('INTC')
    expect(updated.requestedSymbols).not.toContain('QQQ')
    expect(updated.requestedSymbols).not.toContain('SMH')
    expect(updated.plan.sessionReentry?.sessionIncompleteSymbols).toEqual(['NVDA'])
    expect(updated.requestedSymbols).not.toContain('NVDA')

    await runtime.dispose()
    runtime = makeRuntime(config, journalControl)
    const cold = await passAt('2026-09-04T15:02:00.800Z', opening - 21_000_000n, true)
    expect(cold.sessionFills).toEqual(withFee.sessionFills)
    expect(cold.sessionFills?.map(({ availableAt }) => availableAt)).toEqual(events.map(() => seenAt))
    expect(cold.sessionEquityFees?.map(({ availableAt }) => availableAt)).toEqual([feeAt])
    expect(cold.sessionFills?.every((fill) => fill.feeMicros === '0')).toBe(true)
    expect(cold.sessionClosedRoundTrips).toEqual(withFee.sessionClosedRoundTrips)
    expect(requests(cold, 91).requestedSymbols).toEqual(updated.requestedSymbols)

    const beforeRollover = await passAt('2026-09-05T03:59:59.999Z', opening - 21_000_000n, true)
    expect(beforeRollover.sessionClosedRoundTrips).toEqual(cold.sessionClosedRoundTrips)
    const next = await passAt('2026-09-05T04:00:00.000Z', opening - 21_000_000n, true)
    expect(next.sessionClosedRoundTripsError).toBeUndefined()
    expect(next.sessionClosedRoundTrips).toBeUndefined()
    expect(next.sessionIncompleteSymbols).toBeUndefined()
    expect(next.sessionFills).toEqual([])
  })

  test('reconciles 3x margin equity basket with signed negative cash, delayed regulatory fee, and full 3-leg close-out', async () => {
    const t0 = '2026-12-29T14:30:00.000Z'
    const t1 = '2026-12-29T17:18:00.000Z'
    const t2 = '2026-12-29T17:19:00.000Z'
    const t3 = '2026-12-29T17:20:00.000Z'
    const t4 = '2026-12-29T17:21:00.000Z'
    const t5 = '2026-12-29T17:22:00.000Z'
    const openingCash = '93514660000' // $93,514.66
    const openingBp = '374058640000' // $374,058.64
    const negativeCash = '-172873430000' // -$172,873.43 after $266,388.09 3-leg long basket
    const remainingBp = '107670550000' // $107,670.55
    const feeDebit = '-1250000' // -$1.25 regulatory fee
    const negativeCashAfterFee = '-172874680000' // -$172,874.68
    const flatCashAfterFee = '93513410000' // $93,513.41 after full 3-leg close-out at flat marks

    const makeEquityAccount = (
      sourceEventId: string,
      at: string,
      cashMicros: string,
      equityMicros: string,
      buyingPowerMicros: string,
    ): Extract<BrokerEventInput, { readonly _tag: 'Account' }> => {
      const account: AccountSnapshot = {
        schemaVersion: 'bayn.paper-account-snapshot.v2',
        cryptoFeeTier: null,
        accountId,
        status: AccountStatus.Active,
        currency: 'USD',
        cashMicros,
        equityMicros,
        buyingPowerMicros,
        observedAt: at,
      }
      return {
        _tag: 'Account',
        broker: Broker.Alpaca,
        accountId,
        sourceEventId,
        contentHash: Result.getOrThrow(canonicalHashV1Result({ sourceEventId, account })),
        occurredAt: at,
        observedAt: at,
        account,
      }
    }

    const makeEquityPosition = (
      sourceHash: string,
      at: string,
      symbol: string,
      quantityAtoms: string,
      marketValueMicros: string,
    ): PositionEventInput => {
      const position = {
        schemaVersion: 'bayn.position.v2' as const,
        costBasisMicros: marketValueMicros,
        accountId,
        symbol,
        quantityAtoms,
        averageEntryPriceMicros: '100000000',
        marketPriceMicros: '100000000',
        marketValueMicros,
        unrealizedPnlMicros: '0',
        observedAt: at,
      }
      return {
        _tag: 'Position',
        broker: Broker.Alpaca,
        accountId,
        sourceEventId: `position:${sourceHash}:${at}:${symbol}`,
        contentHash: Result.getOrThrow(canonicalHashV1Result({ sourceHash, position })),
        occurredAt: at,
        observedAt: at,
        position,
      }
    }

    const makeEquityFillEvent = (
      id: string,
      at: string,
      symbol: string,
      side: OrderSide,
      quantityAtoms: string,
    ): FillEventInput => {
      const timestamp = Result.getOrThrow(sourceTimestamp(at))
      const fill = {
        schemaVersion: 'bayn.fill.v2' as const,
        accountId,
        fillId: id,
        brokerOrderId: `broker-${id}`,
        clientOrderId: `client-${id}`,
        symbol,
        side,
        quantityAtoms,
        priceAtoms: '100000000000',
        feeMicros: '0',
        occurredAt: at,
      }
      return {
        _tag: 'Fill',
        broker: Broker.Alpaca,
        accountId,
        sourceEventId: id,
        sourceTimestamp: timestamp,
        contentHash: Result.getOrThrow(canonicalHashV1Result({ fill, timestamp })),
        occurredAt: at,
        observedAt: at,
        fill,
      }
    }

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const reconciliation = yield* ReconciliationStore
        const accounting = yield* FillAccountingStore
        const authority = yield* AuthorityGenerationStore
        const grant = yield* overnightGrant(config, t0)

        // 1. Flat opening baseline ($93,514.66 cash, $374,058.64 BP).
        const openCut = yield* reconciliation.reconcile(
          accountId,
          retainBrokerCut(makeEquityAccount('margin-open', t0, openingCash, openingCash, openingBp), {
            accountId,
            sourceHash: hash('margin-open-pos'),
            observedAt: t0,
            positions: [],
          }).pipe(Effect.map((cut) => ({ ...cut, ledgerPostingRequired: false }))),
        )
        expect(openCut.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
        const initialAuthority = yield* grant.activate
        expect(initialAuthority).toMatchObject({ effective: Authority.Execution, kill: KillState.Clear })

        // 2. Open 3-leg margin equity basket totaling $266,388.09 -> signed -$172,873.43 cash.
        const entryFills = [
          makeEquityFillEvent('margin-entry-amd', t1, 'AMD', OrderSide.Buy, '1000000000000'),
          makeEquityFillEvent('margin-entry-nvda', t1, 'NVDA', OrderSide.Buy, '900000000000'),
          makeEquityFillEvent('margin-entry-msft', t1, 'MSFT', OrderSide.Buy, '763880900000'),
        ]
        yield* accounting.accountMany(entryFills)
        const basketPosHash = hash('margin-basket-pos')
        const basketPositions = [
          makeEquityPosition(basketPosHash, t1, 'AMD', '1000000000000', '100000000000'),
          makeEquityPosition(basketPosHash, t1, 'MSFT', '763880900000', '76388090000'),
          makeEquityPosition(basketPosHash, t1, 'NVDA', '900000000000', '90000000000'),
        ]
        const basketCut = yield* reconciliation.reconcile(
          accountId,
          retainBrokerCut(
            makeEquityAccount('margin-basket', t1, negativeCash, openingCash, remainingBp),
            { accountId, sourceHash: basketPosHash, observedAt: t1, positions: basketPositions },
            { fills: entryFills.map((e) => e.fill) },
          ).pipe(Effect.map((cut) => ({ ...cut, ledgerPostingRequired: true }))),
        )
        expect(basketCut.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(basketCut.persisted.reconciliation.discrepancies).toEqual([])
        expect(basketCut.persisted.metrics.cashDifferenceMicros).toBe('0')

        const [snapshotRow] = yield* sql<{ cash: string; equity: string }>`
          SELECT a.cash_micros::text AS cash, a.equity_micros::text AS equity
          FROM account_snapshots a JOIN broker_events e USING(event_id)
          WHERE a.account_id = ${accountId} AND e.source_event_id = 'margin-basket'`
        expect(snapshotRow).toEqual({ cash: negativeCash, equity: openingCash })

        const [valuationRow] = yield* sql<{ cash: string; long_mv: string; equity: string }>`
          SELECT cash_micros::text AS cash, long_market_value_micros::text AS long_mv, equity_micros::text AS equity
          FROM valuations WHERE valuation_id = ${basketCut.snapshot.valuation.valuationId}`
        expect(valuationRow).toEqual({ cash: negativeCash, long_mv: '266388090000', equity: openingCash })

        expect(yield* sql`SELECT count(*)::int AS count FROM broker_fee_accruals`).toEqual([{ count: 0 }])
        expect(yield* authority.readAuthorityState).toEqual(initialAuthority)

        // 3. Delayed equity regulatory FEE activity under negative cash -> retryable CASH_FEES_PENDING, no phantom OBSERVE.
        const fee: Observed<FeeActivity> = {
          value: { accountId, activityId: 'margin-reg-fee-1229', date: '2026-12-29', netAmountMicros: feeDebit },
          evidence: { requestId: 'margin-fee-read', status: 200, contentHash: hash('margin-fee-read'), observedAt: t2 },
        }
        const pendingFee = yield* Effect.flip(
          reconciliation.reconcile(
            accountId,
            retainBrokerCut(
              makeEquityAccount('margin-fee-pending', t2, negativeCash, openingCash, remainingBp),
              {
                accountId,
                sourceHash: hash('margin-fee-pending-pos'),
                observedAt: t2,
                positions: [
                  makeEquityPosition(hash('margin-fee-pending-pos'), t2, 'AMD', '1000000000000', '100000000000'),
                  makeEquityPosition(hash('margin-fee-pending-pos'), t2, 'MSFT', '763880900000', '76388090000'),
                  makeEquityPosition(hash('margin-fee-pending-pos'), t2, 'NVDA', '900000000000', '90000000000'),
                ],
              },
              { fills: entryFills.map((e) => e.fill), fees: [fee] },
            ).pipe(Effect.map((cut) => ({ ...cut, ledgerPostingRequired: false }))),
          ),
        )
        expect(pendingFee).toMatchObject({
          _tag: 'BrokerReadError',
          kind: 'OBSERVATION_PENDING',
          observationFailure: 'CASH_FEES_PENDING',
          retryable: true,
        })
        expect(yield* authority.readAuthorityState).toEqual(initialAuthority)
        expect(yield* sql`SELECT count(*)::int AS count FROM reconciliations WHERE status = 'DISCREPANCY'`).toEqual([
          { count: 0 },
        ])

        // 4. Broker cash reflects the posted regulatory fee -> EXACT.
        const settledFeeHash = hash('margin-fee-settled-pos')
        const settledCut = yield* reconciliation.reconcile(
          accountId,
          retainBrokerCut(
            makeEquityAccount('margin-fee-settled', t3, negativeCashAfterFee, flatCashAfterFee, remainingBp),
            {
              accountId,
              sourceHash: settledFeeHash,
              observedAt: t3,
              positions: [
                makeEquityPosition(settledFeeHash, t3, 'AMD', '1000000000000', '100000000000'),
                makeEquityPosition(settledFeeHash, t3, 'MSFT', '763880900000', '76388090000'),
                makeEquityPosition(settledFeeHash, t3, 'NVDA', '900000000000', '90000000000'),
              ],
            },
            { fills: entryFills.map((e) => e.fill), fees: [fee] },
          ).pipe(Effect.map((cut) => ({ ...cut, ledgerPostingRequired: false }))),
        )
        expect(settledCut.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(
          yield* sql`SELECT count(*)::int AS count FROM broker_fee_accounting WHERE activity_id = 'margin-reg-fee-1229' AND posted_at IS NOT NULL`,
        ).toEqual([{ count: 1 }])

        // 5. Full 3-leg close-out back to flat with positive settled cash -> EXACT, zero record loss.
        const exitFills = [
          makeEquityFillEvent('margin-exit-amd', t4, 'AMD', OrderSide.Sell, '1000000000000'),
          makeEquityFillEvent('margin-exit-msft', t4, 'MSFT', OrderSide.Sell, '763880900000'),
          makeEquityFillEvent('margin-exit-nvda', t4, 'NVDA', OrderSide.Sell, '900000000000'),
        ]
        yield* accounting.accountMany(exitFills)
        const allFills = [...entryFills, ...exitFills].map((e) => e.fill)
        const closeCut = yield* reconciliation.reconcile(
          accountId,
          retainBrokerCut(
            makeEquityAccount('margin-flat', t4, flatCashAfterFee, flatCashAfterFee, openingBp),
            { accountId, sourceHash: hash('margin-flat-pos'), observedAt: t4, positions: [] },
            { fills: allFills, fees: [fee] },
          ).pipe(Effect.map((cut) => ({ ...cut, ledgerPostingRequired: true }))),
        )
        expect(closeCut.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(closeCut.persisted.reconciliation.discrepancies).toEqual([])
        expect(closeCut.snapshot.positions).toEqual([])
        expect(
          yield* sql`SELECT count(*)::int AS count FROM accounting_transactions WHERE account_id = ${accountId}`,
        ).toEqual([{ count: 6 }])
        expect(yield* sql`SELECT count(*)::int AS count FROM broker_fee_accruals`).toEqual([{ count: 0 }])
        expect(yield* authority.readAuthorityState).toEqual(initialAuthority)

        // 6. Adversarial: 1-micro unexplained cash drift still fails closed with DISCREPANCY.
        const driftCut = yield* reconciliation.reconcile(
          accountId,
          retainBrokerCut(
            makeEquityAccount('margin-drift', t5, '93513409999', '93513409999', openingBp),
            { accountId, sourceHash: hash('margin-drift-pos'), observedAt: t5, positions: [] },
            { fills: allFills, fees: [fee] },
          ).pipe(Effect.map((cut) => ({ ...cut, ledgerPostingRequired: false }))),
        )
        expect(driftCut.persisted.reconciliation).toMatchObject({
          status: ReconciliationStatus.Discrepancy,
          discrepancies: [{ kind: DiscrepancyKind.Cash, expected: flatCashAfterFee, observed: '93513409999' }],
        })
      }),
    )
  })

  test('converts retained settled bodies only after every exact order version resolves', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetAndMigratePostgresSchemaWhere((id) => id < 294).pipe(Effect.provide(NodeServices.layer))
        const prior = { ...order(), status: OrderStatus.Canceled }
        const digest = Result.getOrThrow(settledOrderTailHash(accountId, [prior]))
        const bodies = [stripOrderObservedAt(prior)]
        yield* sql`INSERT INTO broker_order_tails (tail_hash, schema_version, account_id, order_count, orders)
          VALUES (${digest}, ${settledOrderTailSchemaVersion}, ${accountId}, 1, ${sql.json(bodies)})`
        expect(Exit.isFailure(yield* Effect.exit(sql.withTransaction(brokerOrderVersions)))).toBe(true)
        expect(yield* sql`SELECT orders FROM broker_order_tails`).toEqual([{ orders: bodies }])

        const event = yield* (yield* BrokerEventStore).ingest(versionedOrderEvent(occurredAt, prior))
        yield* sql.withTransaction(brokerOrderVersions)
        expect(yield* sql`SELECT tail_hash, source_sequences::text[] AS sources FROM broker_order_tails`).toEqual([
          { tail_hash: digest, sources: [event.sourceSequence] },
        ])
      }),
    )
  })

  test('persists settled broker_order_tails once across repolls, enforces immutability and FK, and emits v2 brokerState', async () => {
    const oldOrderAt = '2026-08-10T15:00:00.000Z'
    const recentOrderAt = '2026-08-28T14:25:00.000Z'
    const poll1At = '2026-08-28T14:30:00.000Z'
    const poll2At = '2026-08-28T14:30:03.000Z'
    const oldIntentId = hash('pg-tail-old-intent')
    const recentIntentId = hash('pg-tail-recent-intent')
    const generationHash = hash('pg-tail-generation')
    const cycleId = hash('pg-tail-cycle')
    const policyHash = hash('pg-tail-policy')
    const decisionHash = hash('pg-tail-decision')

    const makeSubmitBody = (symbol: string, clientOrderId: string) => ({
      symbol,
      qty: '1',
      type: 'limit',
      side: 'buy',
      time_in_force: 'day',
      limit_price: '100',
      client_order_id: clientOrderId,
      extended_hours: false,
    })

    const makeCanceledOrder = (
      brokerOrderId: string,
      clientOrderId: string,
      intentId: string,
      symbol: string,
      at: string,
    ) => ({
      schemaVersion: 'bayn.order.v3' as const,
      accountId,
      brokerOrderId,
      clientOrderId,
      intentId,
      symbol,
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: '1000000000',
      filledQuantityAtoms: '0',
      limitPriceMicros: '100000000',
      status: OrderStatus.Canceled,
      observedAt: at,
    })

    const makeFlatAccount = (sourceEventId: string, at: string) => {
      const account: AccountSnapshot = {
        schemaVersion: 'bayn.paper-account-snapshot.v2',
        cryptoFeeTier: null,
        accountId,
        status: AccountStatus.Active,
        currency: 'USD',
        cashMicros: '1000000000',
        equityMicros: '1000000000',
        buyingPowerMicros: '2000000000',
        observedAt: at,
      }
      return {
        _tag: 'Account' as const,
        broker: Broker.Alpaca,
        accountId,
        sourceEventId,
        contentHash: Result.getOrThrow(canonicalHashV1Result({ sourceEventId, account })),
        occurredAt: at,
        observedAt: at,
        account,
      }
    }

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const reconciliation = yield* ReconciliationStore
        const authority = yield* AuthorityGenerationStore
        yield* authority.readOrInitializeObserveAuthority({
          generationHash,
          maximum: Authority.Observe,
        })

        // Seed two terminal canceled intents (one old >5d -> tail, one current-session -> workingOrders).
        const seedTerminalIntent = (
          intentId: string,
          brokerOrderId: string,
          clientOrderId: string,
          symbol: string,
          at: string,
        ) =>
          sql.withTransaction(
            Effect.gen(function* () {
              const body = makeSubmitBody(symbol, clientOrderId)
              const requestHash = Result.getOrThrow(canonicalHashV1Result(body))
              const riskDecisionId = hash(`rd-${intentId}`)
              const expiresAt = '2099-01-01T00:00:00.000Z'
              yield* sql`INSERT INTO intents (
                intent_id, schema_version, account_id, client_order_id, symbol, side, order_type, time_in_force,
                quantity_atoms, notional_limit_micros, limit_price_micros, state,
                created_at, updated_at, cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash
              ) VALUES (
                ${intentId}, 'bayn.execution-intent.v5', ${accountId}, ${clientOrderId}, ${symbol}, ${OrderSide.Buy},
                ${OrderType.Limit}, ${TimeInForce.Day}, 1000000000, 100000000, 100000000, 'PLANNED',
                ${at}, ${at}, ${cycleId}, 'jev', ${decisionHash}, ${policyHash}, ${generationHash}
              )`
              const approvedAt = new Date(Date.parse(at) + 1).toISOString()
              const ioAt = new Date(Date.parse(at) + 2).toISOString()
              const terminalAt = new Date(Date.parse(at) + 3).toISOString()
              yield* sql`INSERT INTO risk_decisions (
                decision_id, schema_version, input_hash, intent_id, policy_hash, outcome, reason_codes, decided_at, expires_at
              ) VALUES (
                ${riskDecisionId}, 'bayn.paper-risk-decision.v1', ${hash(`in-${intentId}`)}, ${intentId},
                ${policyHash}, 'APPROVED', '{}'::text[], ${at}, ${expiresAt}
              )`
              yield* sql`UPDATE intents
                SET state = 'APPROVED', risk_decision_id = ${riskDecisionId}, state_version = state_version + 1, updated_at = ${approvedAt}
                WHERE intent_id = ${intentId}`
              yield* sql`UPDATE intents
                SET state = 'IO_STARTED', state_version = state_version + 1, updated_at = ${ioAt}
                WHERE intent_id = ${intentId}`
              yield* sql`UPDATE intents
                SET state = 'TERMINAL', terminal_outcome = 'CANCELED', state_version = state_version + 1, updated_at = ${terminalAt}
                WHERE intent_id = ${intentId}`
              yield* sql`INSERT INTO mutation_events (
                event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
                request_hash, request_body, broker_order_id, consistency_delay_ms, occurred_at
              ) VALUES (
                ${hash(`mut-start-${intentId}`)}, 'bayn.paper-mutation-event.v1', ${hash(`m-${intentId}`)}, ${intentId}, 1,
                'SUBMIT', 'SUBMIT_STARTED', ${requestHash}, ${sql.json(body)}, NULL, 1000, ${at}
              )`
              yield* sql`INSERT INTO mutation_events (
                event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
                request_hash, request_body, broker_order_id, consistency_delay_ms, occurred_at
              ) VALUES (
                ${hash(`mut-acc-${intentId}`)}, 'bayn.paper-mutation-event.v1', ${hash(`m-${intentId}`)}, ${intentId}, 2,
                'SUBMIT', 'SUBMIT_ACCEPTED', ${requestHash}, NULL, ${brokerOrderId}, 1000, ${at}
              )`
            }),
          )

        yield* sql`INSERT INTO autonomous_cycles (
          cycle_id, schema_version, identity_schema_version, strategy_name, qualification_run_id,
          strategy_protocol_hash, account_id, execution_policy_schema_version, execution_policy_hash,
          strategy_execution_model_hash, submission_window_ms, warmup_after_open_ms, submission_cutoff_before_close_ms,
          window_schema_version, execution_calendar_schema_version, execution_calendar_source, execution_calendar_hash,
          execution_session_date, submission_open_at, execution_open_at, execution_close_at, submission_cutoff_at,
          state, state_version, created_at, updated_at
        ) VALUES (
          ${cycleId}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4', 'jev', ${hash('q')},
          ${hash('proto')}, ${accountId}, 'bayn.autonomous-cycle-execution-policy.v3', ${policyHash},
          ${hash('model')}, 21600000, 600000, 1200000, 'bayn.autonomous-cycle-window.v3',
          'bayn.alpaca-market-calendar-observation.v2', 'alpaca-v2-calendar', ${hash('cal')}, '2026-08-28',
          '2026-08-28T13:40:00Z', '2026-08-28T13:30:00Z', '2026-08-28T20:00:00Z', '2026-08-28T19:40:00Z',
          'PENDING', 1, ${oldOrderAt}, ${oldOrderAt}
        )`
        yield* seedTerminalIntent(oldIntentId, 'broker-old-1', 'client-old-1', 'AMD', oldOrderAt)
        yield* seedTerminalIntent(recentIntentId, 'broker-recent-1', 'client-recent-1', 'NVDA', recentOrderAt)

        const lastIntentId = hash('pg-tail-last-intent')
        yield* seedTerminalIntent(lastIntentId, 'broker-z', 'client-z', 'QQQ', oldOrderAt)
        const old = makeCanceledOrder('broker-old-1', 'client-old-1', oldIntentId, 'AMD', poll1At)
        const recent = makeCanceledOrder('broker-recent-1', 'client-recent-1', recentIntentId, 'NVDA', poll1At)
        const last = makeCanceledOrder('broker-z', 'client-z', lastIntentId, 'QQQ', poll1At)
        const events = yield* BrokerEventStore
        const source = yield* events.ingest(versionedOrderEvent(oldOrderAt, old))
        yield* events.ingest(versionedOrderEvent(recentOrderAt, recent))
        const lastSource = yield* events.ingest(versionedOrderEvent(oldOrderAt, last))

        const poll = (at: string, otherPageAt: string, first = old, firstUpdatedAt = oldOrderAt) =>
          reconciliation.reconcile(
            accountId,
            retainBrokerCut(
              makeFlatAccount(`tail-poll-${at}`, at),
              { accountId, sourceHash: hash(`tail-pos-${at}`), observedAt: at, positions: [] },
              {
                orders: [
                  { ...first, observedAt: at },
                  { ...recent, observedAt: at },
                  { ...last, observedAt: otherPageAt },
                ],
                orderOccurredAtById: new Map([
                  [first.brokerOrderId, firstUpdatedAt],
                  [recent.brokerOrderId, recentOrderAt],
                  [last.brokerOrderId, oldOrderAt],
                ]),
                reconciledAt: at,
              },
            ).pipe(Effect.map((cut) => ({ ...cut, ledgerPostingRequired: false }))),
          )
        const poll1 = yield* poll(poll1At, poll1At)
        expect(poll1.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(poll1.persisted.brokerOrders?.map((o) => o.brokerOrderId)).toEqual(['broker-recent-1'])
        expect(poll1.persisted.settledOrderTail).toMatchObject({ orderCount: 2, latestObservedAt: poll1At })
        const tailHash = poll1.persisted.settledOrderTail!.tailHash

        const pass1 = buildReconciliationPass(poll1, [])
        expect(pass1.brokerState.orders.map((o) => o.brokerOrderId)).toEqual(['broker-recent-1'])
        expect(pass1.brokerState.settledOrderTail).toEqual(poll1.persisted.settledOrderTail)
        expect(Result.getOrThrow(reconciledStateHash(pass1.brokerState))).toBe(
          poll1.persisted.reconciliation.expectedHash,
        )

        const tailRows1 = yield* sql<{
          readonly tail_hash: string
          readonly schema_version: string
          readonly account_id: string
          readonly order_count: number
          readonly sources: readonly string[]
        }>`SELECT tail_hash, schema_version, account_id, order_count, source_sequences::text[] AS sources FROM broker_order_tails`
        expect(tailRows1).toEqual([
          {
            tail_hash: tailHash,
            schema_version: settledOrderTailSchemaVersion,
            account_id: accountId,
            order_count: 2,
            sources: [source.sourceSequence, lastSource.sourceSequence],
          },
        ])

        // The second poll observed two pages at distinct times. Neither creates an order body.
        const poll2 = yield* poll(poll2At, poll1At)
        expect(poll2.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(poll2.persisted.settledOrderTail).toEqual({
          tailHash,
          orderCount: 2,
          latestObservedAt: poll2At,
        })
        expect(yield* sql`SELECT count(*)::int AS count FROM broker_order_tails`).toEqual([{ count: 1 }])
        expect(
          yield* sql`SELECT count(*)::int AS count FROM reconciliations WHERE settled_order_tail_hash = ${tailHash}`,
        ).toEqual([{ count: 2 }])

        expect(yield* sql`SELECT count(*)::int AS count FROM orders`).toEqual([{ count: 3 }])
        const pass2 = buildReconciliationPass(poll2, [])
        expect(yield* readReconciliationOrders(sql, pass2.brokerState)).toEqual(poll2.snapshot.orders)
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              readReconciliationOrders(sql, {
                ...pass2.brokerState,
                reconciliation: { ...pass2.brokerState.reconciliation, reconciliationId: hash('missing') },
              }),
            ),
          ),
        ).toBe(true)

        // A late correction to one economic field requires exactly one new immutable order event.
        const poll3At = '2026-08-28T14:30:06.000Z'
        const correctedAt = '2026-08-10T15:00:01.000Z'
        const correction = { ...old, limitPriceMicros: '101000000', observedAt: poll3At }
        expect(Exit.isFailure(yield* Effect.exit(poll(poll3At, poll2At, correction, correctedAt)))).toBe(true)
        const correctedSource = yield* events.ingest(versionedOrderEvent(correctedAt, correction))
        const poll3 = yield* poll(poll3At, poll2At, correction, correctedAt)
        expect(poll3.persisted.reconciliation.status).toBe(ReconciliationStatus.Discrepancy)
        const correctedTail = poll3.persisted.settledOrderTail!.tailHash
        expect(correctedTail).not.toBe(tailHash)
        expect(yield* sql`SELECT count(*)::int AS count FROM orders`).toEqual([{ count: 4 }])
        expect(
          yield* sql`SELECT source_sequences::text[] AS sources FROM broker_order_tails WHERE tail_hash = ${correctedTail}`,
        ).toEqual([{ sources: [correctedSource.sourceSequence, lastSource.sourceSequence] }])
        expect(yield* readReconciliationOrders(sql, buildReconciliationPass(poll3, []).brokerState)).toEqual(
          poll3.snapshot.orders,
        )
        expect(yield* readReconciliationOrders(sql, pass1.brokerState)).toEqual(poll1.snapshot.orders)

        // Append-only immutability triggers reject UPDATE, DELETE, and TRUNCATE on broker_order_tails.
        const updateExit = yield* Effect.exit(
          sql`UPDATE broker_order_tails SET order_count = 2 WHERE tail_hash = ${tailHash}`,
        )
        expect(Exit.isFailure(updateExit)).toBe(true)
        const deleteExit = yield* Effect.exit(sql`DELETE FROM broker_order_tails WHERE tail_hash = ${tailHash}`)
        expect(Exit.isFailure(deleteExit)).toBe(true)
        const truncateExit = yield* Effect.exit(sql`TRUNCATE TABLE broker_order_tails`)
        expect(Exit.isFailure(truncateExit)).toBe(true)

        const badLink = (account: string, reference: string) =>
          Effect.flip(
            sql`INSERT INTO reconciliations (
            reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
            content_hash, status, discrepancies, reconciled_at, settled_order_tail_hash, settled_order_clock
          ) VALUES (
            ${hash('fk-test-rec')}, 'bayn.paper-reconciliation.v1', ${account},
            ${hash('exp')}, ${hash('exp')}, ${hash('cnt')}, 'EXACT', '[]'::jsonb, ${poll2At}, ${reference}, ${sql.json({ times: [poll2At] })}
          )`,
          )
        const foreignKey = { code: '23503', constraint: 'reconciliation_settled_order_tail_fk' }
        expect((yield* badLink(accountId, hash('nonexistent-tail'))).reason.cause).toMatchObject(foreignKey)
        expect((yield* badLink('other-account', tailHash)).reason.cause).toMatchObject(foreignKey)
      }),
    )
  })

  test('runs every TigerBeetle post and verifyAccount outside WriterFence and retries or fails closed on unlocked drift', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const authority = yield* AuthorityGenerationStore
        const restriction = yield* AuthorityRestrictionStore
        const reconciliation = yield* ReconciliationStore

        yield* authority.readOrInitializeObserveAuthority({
          generationHash: hash('unlocked-tb-cas-generation'),
          maximum: Authority.Observe,
        })

        // Seed opening baseline.
        const baseline = yield* reconciliation.reconcile(accountId, ingestReconciliationCut(false, false))
        expect(baseline.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)

        // 1. Both journal.post and journal.verifyAccount must observe WriterFence as free.
        let postCheckedFence = 0
        let verifyCheckedFence = 0
        journalControl.beforePost = fence.check.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              postCheckedFence += 1
            }),
          ),
          Effect.mapError((cause) =>
            operationalError({ component: 'journal', operation: 'post', message: 'fence held during post', cause }),
          ),
        )
        journalControl.verifyAccount = fence.check.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              verifyCheckedFence += 1
            }),
          ),
          Effect.as(true),
          Effect.mapError((cause) =>
            operationalError({ component: 'journal', operation: 'verify', message: 'fence held during verify', cause }),
          ),
        )

        const feeAt = '2026-08-28T14:32:00.000Z'
        const fee: Observed<FeeActivity> = {
          value: { accountId, activityId: 'unlocked-tb-fee', date: '2026-08-28', netAmountMicros: '-10000' },
          evidence: {
            requestId: 'unlocked-fee-req',
            status: 200,
            contentHash: hash('unlocked-fee-req'),
            observedAt: feeAt,
          },
        }
        const feeCut = (at: string) => {
          const raw = flatAccountEvent()
          const acct = { ...raw.account, observedAt: at, cashMicros: '999990000', equityMicros: '999990000' }
          return retainBrokerCut(
            {
              ...raw,
              sourceEventId: `unlocked-fee:${at}`,
              contentHash: Result.getOrThrow(canonicalHashV1Result(acct)),
              occurredAt: at,
              observedAt: at,
              account: acct,
            },
            { ...positionSnapshot(hash(`unlocked-fee:${at}`), []), observedAt: at },
            { fees: [fee] },
          ).pipe(Effect.map((cut) => ({ ...cut, ledgerPostingRequired: false })))
        }
        const withFee = yield* reconciliation.reconcile(accountId, feeCut(feeAt))
        expect(withFee.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(postCheckedFence).toBe(1)
        expect(verifyCheckedFence).toBe(1)

        // 2. Concurrent authority_state mutation during unlocked verifyAccount triggers CAS retry once, then succeeds.
        let verifyAttempts = 0
        delete journalControl.beforePost
        journalControl.verifyAccount = Effect.gen(function* () {
          verifyAttempts += 1
          yield* fence.check.pipe(
            Effect.mapError((cause) =>
              operationalError({ component: 'journal', operation: 'verify', message: 'fence held', cause }),
            ),
          )
          if (verifyAttempts === 1) {
            yield* restriction.restrictAuthority('concurrent-drift-during-verify', '2026-08-28T14:33:00.000Z').pipe(
              Effect.mapError((cause) =>
                operationalError({
                  component: 'journal',
                  operation: 'verify',
                  message: 'drift injection failed',
                  cause,
                }),
              ),
            )
          }
          return true
        })
        const afterDriftRetry = yield* reconciliation.reconcile(accountId, feeCut('2026-08-28T14:33:00.000Z'))
        expect(verifyAttempts).toBe(2)
        expect(afterDriftRetry.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(afterDriftRetry.persisted.riskContext.authority?.kill).toBe(KillState.Active)

        // 3. Persistent fingerprint drift across all retries fails closed with preparation-contention without stamping EXACT.
        let persistentAttempts = 0
        const beforeCountRows = yield* sql<{ count: number }>`SELECT count(*)::int AS count FROM reconciliations`
        const beforeCount = beforeCountRows[0]!.count
        journalControl.verifyAccount = Effect.gen(function* () {
          persistentAttempts += 1
          yield* sql`
            INSERT INTO public.reconciliation_account_revisions (account_id, table_name)
            VALUES (${accountId}, 'mutation_events')
            ON CONFLICT (account_id, table_name) DO UPDATE SET revision = reconciliation_account_revisions.revision + 1
          `.pipe(
            Effect.mapError((cause) =>
              operationalError({ component: 'journal', operation: 'verify', message: 'revision bump failed', cause }),
            ),
          )
          return true
        })
        const contended = yield* reconciliation
          .reconcile(accountId, feeCut('2026-08-28T14:34:00.000Z'))
          .pipe(Effect.flip)
        expect(persistentAttempts).toBe(3)
        expect(contended).toMatchObject({
          operation: 'reconciliation',
          failure: 'query',
          cause: {
            _tag: 'ReconciliationStoreError',
            operation: 'reconcile',
            failure: 'preparation-contention',
          },
        })
        expect(yield* sql<{ count: number }>`SELECT count(*)::int AS count FROM reconciliations`).toEqual([
          { count: beforeCount },
        ])

        // 4. Concurrent jev_be30_commands insert (without touching intents or orders) during unlocked verifyAccount triggers CAS retry.
        const be30IntentId = hash('unlocked-be30-drift-intent')
        const be30GenHash = hash('unlocked-tb-cas-generation')
        yield* sql`ALTER TABLE intents DISABLE TRIGGER USER`
        yield* sql`
          INSERT INTO intents (
            intent_id, schema_version, authority_generation_hash, strategy_name, cycle_id, decision_hash, policy_hash,
            account_id, client_order_id, symbol, side, order_type, time_in_force, quantity_atoms,
            notional_limit_micros, limit_price_micros, protection, state, created_at, updated_at
          ) VALUES (
            ${be30IntentId}, 'bayn.execution-intent.v5', ${be30GenHash}, 'jev',
            ${hash('unlocked-be30-cycle')}, ${hash('unlocked-be30-decision')}, ${hash('unlocked-be30-policy')},
            ${accountId}, 'be30-drift-client', 'NVDA', 'BUY', 'LIMIT', 'DAY',
            1000000000, 100000000, 100000000,
            ${sql.json({
              _tag: 'Bracket',
              stopPriceMicros: '90000000',
              stopLimitPriceMicros: '89000000',
              profitLimitPriceMicros: '110000000',
            })}, 'PLANNED', ${occurredAt}, ${occurredAt}
          )
        `
        yield* sql`ALTER TABLE intents ENABLE TRIGGER USER`
        let be30VerifyAttempts = 0
        journalControl.verifyAccount = Effect.gen(function* () {
          be30VerifyAttempts += 1
          yield* fence.check.pipe(
            Effect.mapError((cause) =>
              operationalError({ component: 'journal', operation: 'verify', message: 'fence held', cause }),
            ),
          )
          if (be30VerifyAttempts === 1) {
            const be30Command = {
              schemaVersion: 'bayn.jev-be30.v1',
              intentId: be30IntentId,
              accountId,
              requestHash: hash('be30-drift-req'),
              replacementClientOrderId: 'be30-replacement-client',
              parentBrokerOrderId: 'be30-parent-order',
              stopPriceMicros: '95000000',
              stopLimitPriceMicros: '94000000',
              validUntil: '2026-08-28T15:00:00.000Z',
              snapshot: {
                protection: {
                  identity: {
                    brokerOrderId: 'be30-replaced-stop-order',
                  },
                },
              },
            }
            yield* sql`
              INSERT INTO jev_be30_commands (intent_id, account_id, command_hash, command, admitted_at)
              VALUES (
                ${be30IntentId}, ${accountId}, ${Result.getOrThrow(canonicalHashV1Result(be30Command))}, ${sql.json(be30Command)},
                '2026-08-28T14:35:00.000Z'::timestamptz
              )
            `.pipe(
              Effect.mapError((cause) =>
                operationalError({ component: 'journal', operation: 'verify', message: 'be30 insert failed', cause }),
              ),
            )
          }
          return true
        })
        const afterBe30Drift = yield* reconciliation.reconcile(accountId, feeCut('2026-08-28T14:35:00.000Z'))
        expect(be30VerifyAttempts).toBe(2)
        expect(afterBe30Drift.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
      }),
    )
  })

  test('defers sub-quantum cash settlement and fee prep until fill receipts commit so bayn_cash_settlement_source_guard passes and converges EXACT', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const events = yield* BrokerEventStore
        const accounting = yield* FillAccountingStore
        const valuations = yield* ValuationStore
        const reconciliation = yield* ReconciliationStore

        const openAt = '2026-08-28T14:00:00.000Z'
        const openBase = flatAccountEvent()
        const openAcct = { ...openBase.account, observedAt: openAt }
        const openReceipt = yield* events.ingest({
          ...openBase,
          sourceEventId: 'subquantum-open',
          contentHash: Result.getOrThrow(
            canonicalHashV1Result({ sourceEventId: 'subquantum-open', account: openAcct }),
          ),
          occurredAt: openAt,
          observedAt: openAt,
          account: openAcct,
        })
        yield* reconciliation.retainCashReporting({
          account: openAcct,
          accountEventId: openReceipt.eventId,
          cashReportingQuantumMicros: '10000',
        })

        // Brand-new sub-quantum BTC/USD fill: cashDelta = -100_004_900 micros, rounding delta = +4_900 micros -> cash = 900_000_000.
        const fillAt = '2026-08-28T14:31:00.000Z'
        const baseFill = fillEvent('subquantum-btc-buy', OrderSide.Buy, '1000000000', '100004900')
        const fill = { ...baseFill.fill, symbol: 'BTC/USD', feeMicros: '0', occurredAt: fillAt }
        const fillTs = Result.getOrThrow(sourceTimestamp(fillAt))
        const fillInput: FillEventInput = {
          ...baseFill,
          fill,
          occurredAt: fillAt,
          observedAt: fillAt,
          sourceTimestamp: fillTs,
          contentHash: Result.getOrThrow(canonicalHashV1Result({ fill, timestamp: fillTs })),
        }

        const postWitnesses: Array<{
          readonly txs: number
          readonly receipts: number
          readonly settlements: number
          readonly postedSettlements: number
        }> = []
        journalControl.beforePost = Effect.gen(function* () {
          yield* fence.check.pipe(
            Effect.mapError((cause) =>
              operationalError({ component: 'journal', operation: 'post', message: 'fence held during post', cause }),
            ),
          )
          const [counts] = yield* Effect.scoped(
            Effect.gen(function* () {
              const observer = yield* sql.reserve
              return yield* observer.executeValues(
                `SELECT
                  (SELECT count(*)::int FROM accounting_transactions WHERE account_id = $1),
                  (SELECT count(*)::int FROM accounting_receipts),
                  (SELECT count(*)::int FROM broker_cash_settlements WHERE account_id = $1),
                  (SELECT count(*)::int FROM broker_cash_settlements WHERE account_id = $1 AND posted_at IS NOT NULL)`,
                [accountId],
              )
            }),
          ).pipe(
            Effect.mapError((cause) =>
              operationalError({ component: 'journal', operation: 'post', message: 'observer failed', cause }),
            ),
          )
          postWitnesses.push({
            txs: Number(counts?.[0] ?? 0),
            receipts: Number(counts?.[1] ?? 0),
            settlements: Number(counts?.[2] ?? 0),
            postedSettlements: Number(counts?.[3] ?? 0),
          })
        })
        let verifySawFenceFree = false
        journalControl.verifyAccount = fence.check.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              verifySawFenceFree = true
            }),
          ),
          Effect.as(true),
          Effect.mapError((cause) =>
            operationalError({ component: 'journal', operation: 'verify', message: 'fence held during verify', cause }),
          ),
        )

        const cutAt = '2026-08-28T14:32:00.000Z'
        const result = yield* reconciliation.reconcile(
          accountId,
          Effect.gen(function* () {
            const cutAcct = {
              ...openAcct,
              cashMicros: '900000000',
              equityMicros: '1000004900',
              buyingPowerMicros: '900000000',
              observedAt: cutAt,
            }
            const acctReceipt = yield* events.ingest({
              ...openBase,
              sourceEventId: 'subquantum-cut-account',
              contentHash: Result.getOrThrow(
                canonicalHashV1Result({ sourceEventId: 'subquantum-cut-account', account: cutAcct }),
              ),
              occurredAt: cutAt,
              observedAt: cutAt,
              account: cutAcct,
            })
            yield* reconciliation.retainCashReporting({
              account: cutAcct,
              accountEventId: acctReceipt.eventId,
              cashReportingQuantumMicros: '10000',
            })
            yield* accounting.accountMany([fillInput])
            const posHash = hash('subquantum-cut-pos')
            const posInput = {
              ...positionEvent(posHash, 'BTC/USD', '1000000000', '100004900'),
              sourceEventId: `position:${posHash}:${cutAt}:BTC/USD`,
              occurredAt: cutAt,
              observedAt: cutAt,
              position: {
                schemaVersion: 'bayn.position.v2' as const,
                accountId,
                symbol: 'BTC/USD',
                quantityAtoms: '1000000000',
                averageEntryPriceMicros: '100004900',
                costBasisMicros: '100004900',
                marketPriceMicros: '100004900',
                marketValueMicros: '100004900',
                unrealizedPnlMicros: '0',
                observedAt: cutAt,
              },
            }
            posInput.contentHash = Result.getOrThrow(
              canonicalHashV1Result({ sourceHash: posHash, position: posInput.position }),
            )
            const posSnap = yield* events.ingestPositions({
              ...positionSnapshot(posHash, [posInput]),
              observedAt: cutAt,
            })
            const valuation = yield* valuations.value({
              accountEventId: acctReceipt.eventId,
              positionSnapshotId: posSnap.snapshotId,
            })
            return {
              account: cutAcct,
              cashReportingQuantumMicros: '10000' as const,
              positions: [posInput.position],
              positionsObservedAt: cutAt,
              positionSnapshotId: posSnap.snapshotId,
              accountEventId: acctReceipt.eventId,
              orders: [],
              ordersObservedAt: cutAt,
              fills: [fill],
              fees: [],
              valuation,
              reconciledAt: cutAt,
              ledgerPostingRequired: true,
            }
          }),
        )

        expect(result.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(verifySawFenceFree).toBe(true)
        // Post #1 (fill): TX 1 committed accounting_transactions; no receipts or cash settlements yet.
        // Post #2 (cash settlement): TX 2 committed accounting_receipts and broker_cash_settlements (passing trigger).
        expect(postWitnesses).toEqual([
          { txs: 1, receipts: 0, settlements: 0, postedSettlements: 0 },
          { txs: 1, receipts: 1, settlements: 1, postedSettlements: 0 },
        ])
        expect(yield* readCashSettlements(sql, accountId)).toMatchObject([
          { rounding_delta_micros: '4900', posted: true },
        ])
      }),
    )
  })
})
