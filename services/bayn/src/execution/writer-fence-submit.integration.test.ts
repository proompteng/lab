import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Clock, Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime, Redacted, Result } from 'effect'

import {
  AccountStatus as AlpacaAccountStatus,
  AssetClass,
  OrderClass,
  OrderSide as AlpacaOrderSide,
  OrderStatus as AlpacaOrderStatus,
  OrderType as AlpacaOrderType,
  TimeInForce as AlpacaTimeInForce,
  type Account,
  type BrokerReadShape,
  type Order as AlpacaOrder,
  type ReadEvidence,
  type ReadResult,
} from '../broker/alpaca/model'
import { BrokerRead } from '../broker/alpaca/model'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { MutationOperation, unknownOutcome } from '../broker/alpaca-mutations/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import type { RuntimeConfig } from '../config/model'
import { ExecutionStoreLive } from '../db/execution-store'
import { PostgresClientLive } from '../db/postgres-client'
import { postgresMigrations } from '../db/postgres-migrations'
import { readFinalExecutionRiskContext, verifyBrokerStateVersion } from '../db/reconciliation'
import { canonicalHashV1Result, sha256 } from '../hash'
import { candidateJevProtocolV61Identity } from '../jev/protocol'
import { Journal, type JournalService } from '../ledger'
import { ReconciliationClock, runOnce } from '../reconciler'
import { BrokerMode, type Policy } from '../risk'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../testing/postgres-template.test-support'
import { config as fixtureConfig } from '../testing/runtime-fixtures'
import { currentUtcInstant } from '../time'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeExecutionAuthority,
  noCapitalAuthority,
  type ExecutionStrategyIdentity,
} from './authority'
import { makeBrokerStateCache } from './broker-state-cache'
import { brokerAssetFixture, submissionProjectionFixture } from './broker-state-cache.fixture'
import {
  Authority,
  DiscrepancyKind,
  IntentState,
  KillState,
  OrderSide,
  OrderType,
  ReconciliationStatus,
  RiskOutcome,
  TimeInForce,
  intentPlanSchemaVersion,
  type RiskDecision,
} from './contracts'
import { ExecutionError, ExecutionFailure } from './coordinator'
import { IntentStore, planExecutionIntent } from './intents/domain'
import { IntentStoreLive } from './intents/postgres'
import { MutationEventType, MutationStore } from './mutations/model'
import { MutationStoreLive } from './mutations/program'
import { makeExecutionProgram } from './runtime-program'
import { WriterFence, WriterFenceLive } from './writer-fence'

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe

const accountId = `replay-${sha256('wave2b-submit-fence-account')}`
const strategy: ExecutionStrategyIdentity = {
  name: 'jev',
  behaviorHash: candidateJevProtocolV61Identity.behaviorHash,
  parameterHash: sha256('wave2b-parameter'),
  parameterSchemaVersion: 'bayn.jev.protocol.v61',
}
const brokerIdentity = Result.getOrThrow(
  makeBrokerIdentity({
    schemaVersion: 'bayn.broker-identity.v2',
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Sandbox,
    accountId,
  }),
)
const riskPolicy: Policy = {
  schemaVersion: 'bayn.execution-risk-policy.v4',
  accountId,
  brokerMode: BrokerMode.Execution,
  allowedSymbols: ['AMD'],
  allowedOrderTypes: [OrderType.Limit],
  allowedTimeInForce: [TimeInForce.Day],
  maxOrderNotionalMicros: '10000000000',
  maxSymbolExposureMicros: '25000000000',
  maxGrossExposureMicros: '100000000000',
  maxNetExposureMicros: '100000000000',
  maxDailyTradedNotionalMicros: '200000000000',
  maxDailyLossMicros: '1000000000',
  maxDrawdownMicros: '1000000000',
  maxIntentAgeMs: 300_000,
  maxBrokerStateAgeMs: 300_000,
  maxMarketDataAgeMs: 300_000,
  maxAdverseSlippageBps: 10,
  maxOpenOrders: 5,
  decisionTtlMs: 300_000,
}
const riskPolicyHash = Result.getOrThrow(canonicalHashV1Result(riskPolicy))

const noopJournal: JournalService = {
  post: () => Effect.void,
  verifyAccount: () => Effect.succeed(true),
  journalAndReconcile: () => Effect.die(new Error('unexpected simulation journal call')),
  check: Effect.void,
  checkRun: () => Effect.void,
}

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

const makeMainRuntime = (url: string) => {
  const cfg = makeConfig(url)
  const pgLayer = PostgresClientLive(cfg).pipe(Layer.provide(NodeServices.layer))
  const fenceLayer = WriterFenceLive.pipe(Layer.provideMerge(pgLayer))
  const journalLayer = Layer.succeed(Journal, noopJournal)
  return ManagedRuntime.make(
    Layer.mergeAll(
      pgLayer,
      fenceLayer,
      journalLayer,
      ExecutionStoreLive(cfg).pipe(Layer.provide(fenceLayer), Layer.provide(journalLayer)),
      IntentStoreLive.pipe(Layer.provide(fenceLayer)),
      MutationStoreLive.pipe(Layer.provide(fenceLayer)),
    ),
  )
}

const makeContenderRuntime = (url: string) =>
  ManagedRuntime.make(
    WriterFenceLive.pipe(
      Layer.provideMerge(PostgresClientLive(makeConfig(url))),
      Layer.provideMerge(NodeServices.layer),
    ),
  )

const makeBrokerAccount = (at: string): Account => ({
  id: accountId,
  status: AlpacaAccountStatus.Active,
  currency: 'USD',
  cashMicros: '10000000000',
  equityMicros: '10000000000',
  lastEquityMicros: '10000000000',
  buyingPowerMicros: '10000000000',
  nonMarginableBuyingPowerMicros: null,
  cryptoStatus: null,
  cryptoFeeTier: null,
  cashReportingQuantumMicros: '1',
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  observedAt: at,
})

const makeReadEvidence = (label: string, at: string, payload: unknown): ReadEvidence => ({
  requestId: `req-${label}-${at}`,
  status: 200,
  contentHash: Result.getOrThrow(canonicalHashV1Result({ label, at, payload })),
  observedAt: at,
})

const baseRegularSessionMs = Date.parse('2026-07-24T15:00:00.000Z')

const makeRegularSessionClockService = (): Clock.Clock => {
  const baseClock = Clock.Clock.defaultValue()
  const offsetMs = baseRegularSessionMs - baseClock.currentTimeMillisUnsafe()
  let lastMs = baseRegularSessionMs
  const wallMillis = () => {
    const candidate = baseClock.currentTimeMillisUnsafe() + offsetMs
    if (candidate > lastMs) lastMs = candidate
    return lastMs
  }
  const wallNanos = () => BigInt(wallMillis()) * 1_000_000n
  return {
    currentTimeMillisUnsafe: wallMillis,
    currentTimeMillis: Effect.sync(wallMillis),
    currentTimeNanosUnsafe: wallNanos,
    currentTimeNanos: Effect.sync(wallNanos),
    monotonicTimeNanosUnsafe: () => baseClock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: baseClock.monotonicTimeNanos,
    sleep: (duration) => baseClock.sleep(duration),
  }
}

const stampOrderObservedAt = (order: AlpacaOrder, at: string): AlpacaOrder => ({
  ...order,
  observedAt: at,
  ...(order.legs === undefined
    ? {}
    : {
        legs: order.legs.map((leg) => ({ ...leg, observedAt: at })),
      }),
})

const makeDynamicBrokerRead = (options: {
  readonly now: Effect.Effect<string>
  readonly getOrders: () => readonly AlpacaOrder[]
  readonly onAssetBySymbol?: () => Effect.Effect<void>
}): { readonly direct: BrokerReadShape; readonly projected: BrokerReadShape } => {
  let seq = 0
  const wrap = <A>(label: string, build: (at: string) => A): Effect.Effect<ReadResult<A>> =>
    options.now.pipe(
      Effect.map((at) => {
        seq += 1
        const value = build(at)
        return { value, evidence: makeReadEvidence(`${label}-${seq}`, at, value) }
      }),
    )
  const direct: BrokerReadShape = {
    account: wrap('account', (at) => makeBrokerAccount(at)),
    accountConfiguration: Effect.die(new Error('unexpected accountConfiguration read')),
    assetBySymbol: (symbol) =>
      (options.onAssetBySymbol?.() ?? Effect.void).pipe(
        Effect.andThen(wrap('asset', (at) => brokerAssetFixture(symbol, at))),
      ),
    positions: wrap('positions', () => []),
    orders: () => wrap('orders', (at) => options.getOrders().map((order) => stampOrderObservedAt(order, at))),
    orderById: () => Effect.die(new Error('unexpected orderById read')),
    orderByClientId: (clientOrderId) =>
      options.now.pipe(
        Effect.flatMap((at) => {
          const found = options.getOrders().find((order) => order.clientOrderId === clientOrderId)
          if (found === undefined) {
            return Effect.die(new Error(`unexpected missing order lookup for ${clientOrderId}`))
          }
          const observed = stampOrderObservedAt(found, at)
          return Effect.succeed({ value: observed, evidence: makeReadEvidence('lookup', at, observed) })
        }),
      ),
    feeActivities: () => wrap('fees', () => ({ items: [] })),
    fillActivities: () => wrap('fills', () => ({ items: [] })),
    marketCalendar: () => Effect.die(new Error('unexpected marketCalendar read')),
  }
  return { direct, projected: submissionProjectionFixture(direct) }
}

const seedExecutionFixture = (brokerRead: BrokerReadShape, clock: Effect.Effect<string>, label: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const intents = yield* IntentStore
    const now = yield* clock
    const nowMs = Date.parse(now)
    const earlier = new Date(nowMs - 10_000).toISOString()
    const activatedAt = new Date(nowMs - 9_000).toISOString()

    yield* sql`
      INSERT INTO simulated_execution_clocks (account_id, source_manifest_hash, observed_at)
      VALUES (${accountId}, ${sha256(`wave2b-sim-manifest-${label}`)}, ${now})
    `

    // 1. Seed opening account snapshot & initial EXACT baseline reconciliation via real runOnce.
    const openingPass = yield* runOnce.pipe(
      Effect.provideService(BrokerRead, brokerRead),
      Effect.provideService(ReconciliationClock, clock),
    )
    expect(openingPass.report.reconciliation.status).toBe(ReconciliationStatus.Exact)

    const parentGenHash = sha256(`wave2b-parent-gen-${label}`)
    const genHash = sha256(`wave2b-gen-${label}`)
    const cycleId = sha256(`wave2b-cycle-${label}`)
    const decisionHash = sha256(`wave2b-decision-${label}`)
    const sessionDate = now.slice(0, 10)
    const openAt = `${sessionDate}T00:00:00.000Z`
    const closeAt = `${sessionDate}T23:59:59.999Z`

    yield* sql`
      INSERT INTO authority_generations (
        generation_hash, schema_version, previous_generation_hash, maximum,
        authority_version, activated_at
      ) VALUES (
        ${parentGenHash}, 'bayn.authority-generation-history.v1', NULL,
        'OBSERVE', 1, ${earlier}
      )
    `
    yield* sql`
      INSERT INTO authority_generations (
        generation_hash, schema_version, activation_schema_version, previous_generation_hash,
        maximum, authority_version, activation_source_revision, activation_image_repository,
        activation_image_digest, strategy_name, strategy_behavior_hash, strategy_parameter_hash,
        strategy_parameter_schema_version, strategy_protocol_hash, account_id,
        broker_identity_schema_version, broker_identity_hash, broker_provider, broker_environment,
        risk_policy_hash, proof_plan_hash, reconciliation_id, reconciliation_content_hash,
        research_plan_hash, activated_at
      ) VALUES (
        ${genHash}, 'bayn.authority-generation-history.v1',
        'bayn.paper-authority-generation.v3', ${parentGenHash}, 'PAPER', 2,
        ${'3'.repeat(40)}, 'registry.example.test/lab/bayn', ${`sha256:${'4'.repeat(64)}`},
        ${strategy.name}, ${strategy.behaviorHash}, ${strategy.parameterHash},
        ${strategy.parameterSchemaVersion}, ${sha256('wave2b-protocol')}, ${accountId},
        'bayn.broker-identity.v2', ${brokerIdentity.identityHash}, 'alpaca', 'sandbox',
        ${riskPolicyHash}, ${sha256('wave2b-proof')},
        ${openingPass.report.reconciliation.reconciliationId},
        ${openingPass.report.reconciliation.contentHash},
        ${sha256('wave2b-research')}, ${activatedAt}
      )
    `
    yield* sql`
      INSERT INTO authority_state (
        singleton, schema_version, generation_hash, maximum, effective, kill_state, reason, version, updated_at
      ) VALUES (
        true, 'bayn.paper-authority.v1', ${parentGenHash}, 'OBSERVE', 'OBSERVE', 'CLEAR', NULL, 1, ${earlier}
      )
    `
    yield* sql`
      UPDATE authority_state
      SET generation_hash = ${genHash},
          maximum = 'PAPER',
          effective = 'PAPER',
          version = 2,
          updated_at = ${activatedAt}
      WHERE singleton
    `
    yield* sql`
      INSERT INTO autonomous_cycles (
        cycle_id, schema_version, identity_schema_version, strategy_name,
        qualification_run_id, strategy_protocol_hash, account_id,
        execution_policy_schema_version, execution_policy_hash,
        strategy_execution_model_hash, submission_window_ms, warmup_after_open_ms,
        submission_cutoff_before_close_ms, window_schema_version,
        execution_calendar_schema_version, execution_calendar_source, execution_calendar_hash,
        execution_session_date, submission_open_at, execution_open_at, execution_close_at,
        submission_cutoff_at, state, state_version, created_at, updated_at
      ) VALUES (
        ${cycleId}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4', ${strategy.name},
        ${sha256(`wave2b-qual-${label}`)}, ${sha256('wave2b-protocol')}, ${accountId},
        'bayn.autonomous-cycle-execution-policy.v3', ${sha256('wave2b-exec-policy')},
        ${sha256('wave2b-exec-model')}, ${Date.parse(closeAt) - Date.parse(openAt)}, 0, 0,
        'bayn.autonomous-cycle-window.v3', 'bayn.alpaca-market-calendar-observation.v2',
        'alpaca-v2-calendar', ${sha256('wave2b-cal')}, ${sessionDate},
        ${openAt}, ${openAt}, ${closeAt}, ${closeAt},
        'PENDING', 1, ${earlier}, ${earlier}
      )
    `
    yield* sql`
      UPDATE autonomous_cycles
      SET state = 'ACTIVE', state_version = 2, updated_at = ${activatedAt}
      WHERE cycle_id = ${cycleId}
    `

    // 2. Run a fresh reconciliation after authority_state is active so brokerStateCache records exact authority.
    yield* Effect.sleep('5 millis')
    const baseline = yield* runOnce.pipe(
      Effect.provideService(BrokerRead, brokerRead),
      Effect.provideService(ReconciliationClock, clock),
    )
    expect(baseline.report.reconciliation.status).toBe(ReconciliationStatus.Exact)
    expect(baseline.riskContext.authority?.generationHash).toBe(genHash)

    // 3. Plan & commit an APPROVED intent via real IntentStoreLive.
    const plannedAt = new Date(nowMs - 1_000).toISOString()
    const decidedAt = new Date(nowMs - 500).toISOString()
    const riskExpiresAt = new Date(nowMs + 300_000).toISOString()
    const plannedIntent = yield* planExecutionIntent(
      {
        schemaVersion: intentPlanSchemaVersion,
        strategyName: strategy.name,
        cycleId,
        decisionHash,
        policyHash: riskPolicyHash,
        accountId,
        symbol: 'AMD',
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: '1000000000',
        notionalLimitMicros: '100000000',
        limitPriceMicros: '100000000',
        protection: {
          _tag: 'Bracket',
          stopPriceMicros: '98000000',
          stopLimitPriceMicros: '97500000',
          profitLimitPriceMicros: '104000000',
        },
        createdAt: plannedAt,
      },
      { authority: baseline.riskContext.authority! },
    )
    const decisionMaterial = {
      schemaVersion: 'bayn.paper-risk-decision.v1' as const,
      inputHash: sha256(`wave2b-risk-input-${label}`),
      intentId: plannedIntent.intentId,
      policyHash: riskPolicyHash,
      outcome: RiskOutcome.Approved,
      reasonCodes: [] as const,
      decidedAt,
      expiresAt: riskExpiresAt,
    }
    const decision: RiskDecision = {
      ...decisionMaterial,
      decisionId: Result.getOrThrow(canonicalHashV1Result(decisionMaterial)),
    }
    const shadowBoundAt = new Date(nowMs - 8_000).toISOString()
    const shadowDocBase = {
      schemaVersion: 'bayn.paper-cycle-decision.v2',
      mode: 'PAPER',
      dispatchable: true,
      bindings: {
        accountId,
        cycleId,
        authorityGenerationHash: genHash,
        strategyName: strategy.name,
        strategyDecisionHash: decisionHash,
        policyHash: riskPolicyHash,
      },
      targetPlan: {
        status: 'PLANNED',
        targets: [{ symbol: 'AMD', referencePriceMicros: '100000000' }],
      },
      orderedIntentIds: [plannedIntent.intentId],
      deltaRisk: [
        {
          evaluation: {
            input: { intentId: plannedIntent.intentId },
            decision: { intentId: plannedIntent.intentId, decisionId: decision.decisionId, outcome: 'APPROVED' },
          },
          facts: {
            state: { referencePriceMicros: '100000000' },
          },
        },
      ],
      strategyDecision: {
        schemaVersion: 'bayn.intraday-alpha-target.v4',
        exitPolicy: {
          plans: {
            AMD: {
              maximumQuantityAtoms: '1000000000',
              levels: {
                maximumEntryPriceMicros: '100000000',
                stopPriceMicros: '98000000',
                stopLimitPriceMicros: '97500000',
                profitLimitPriceMicros: '104000000',
              },
            },
          },
        },
      },
      createdAt: shadowBoundAt,
    }
    const shadowContentHash = sha256(JSON.stringify(shadowDocBase))
    const shadowDoc = { ...shadowDocBase, contentHash: shadowContentHash }
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at)
          VALUES (${cycleId}, 'bayn.paper-cycle-decision.v2', ${sql.json(shadowDoc)}::jsonb, ${shadowBoundAt})
        `
        yield* sql`
          UPDATE autonomous_cycles
          SET snapshot_id = ${sha256(`wave2b-snap-${label}`)},
              decision_hash = ${shadowContentHash},
              state_version = 3,
              updated_at = ${shadowBoundAt}
          WHERE cycle_id = ${cycleId}
        `
      }),
    )
    yield* intents.commit(plannedIntent, decision)

    const authority = Result.getOrThrow(
      makeExecutionAuthority({
        brokerIdentity,
        brokerAccess: BrokerAccess.Mutation,
        capitalAuthority: grantedCapitalAuthority(genHash),
        strategy,
        observedAt: now,
      }),
    )

    // Create a scratch table for measuring concurrent WriterFence write latency.
    yield* sql`CREATE TABLE IF NOT EXISTS public.wave2b_contender_probe (id integer PRIMARY KEY)`
    yield* sql`TRUNCATE public.wave2b_contender_probe`

    return { baseline, authority, intent: plannedIntent, genHash, riskExpiresAt }
  })

const makeAcceptedOrder = (
  intent: {
    readonly accountId: string
    readonly clientOrderId: string
    readonly symbol: string
    readonly quantityAtoms: string
    readonly limitPriceMicros: string
  },
  brokerOrderId: string,
  at: string,
): AlpacaOrder => ({
  accountId: intent.accountId,
  brokerOrderId,
  clientOrderId: intent.clientOrderId,
  createdAt: at,
  updatedAt: at,
  submittedAt: at,
  assetId: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
  symbol: intent.symbol,
  assetClass: AssetClass.UsEquity,
  quantityAtoms: intent.quantityAtoms,
  filledQuantityAtoms: '0',
  orderClass: OrderClass.Bracket,
  orderType: AlpacaOrderType.Limit,
  limitPriceMicros: intent.limitPriceMicros,
  side: AlpacaOrderSide.Buy,
  timeInForce: AlpacaTimeInForce.Day,
  status: AlpacaOrderStatus.New,
  extendedHours: false,
  observedAt: at,
  legs: [
    {
      accountId: intent.accountId,
      brokerOrderId: `${brokerOrderId}-tp`,
      clientOrderId: `${intent.clientOrderId}-tp`,
      parentBrokerOrderId: brokerOrderId,
      createdAt: at,
      updatedAt: at,
      submittedAt: at,
      assetId: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
      symbol: intent.symbol,
      assetClass: AssetClass.UsEquity,
      quantityAtoms: intent.quantityAtoms,
      filledQuantityAtoms: '0',
      orderClass: OrderClass.Bracket,
      orderType: AlpacaOrderType.Limit,
      limitPriceMicros: '104000000',
      side: AlpacaOrderSide.Sell,
      timeInForce: AlpacaTimeInForce.Day,
      status: AlpacaOrderStatus.Held,
      extendedHours: false,
      observedAt: at,
    },
    {
      accountId: intent.accountId,
      brokerOrderId: `${brokerOrderId}-sl`,
      clientOrderId: `${intent.clientOrderId}-sl`,
      parentBrokerOrderId: brokerOrderId,
      createdAt: at,
      updatedAt: at,
      submittedAt: at,
      assetId: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
      symbol: intent.symbol,
      assetClass: AssetClass.UsEquity,
      quantityAtoms: intent.quantityAtoms,
      filledQuantityAtoms: '0',
      orderClass: OrderClass.Bracket,
      orderType: AlpacaOrderType.StopLimit,
      stopPriceMicros: '98000000',
      limitPriceMicros: '97500000',
      side: AlpacaOrderSide.Sell,
      timeInForce: AlpacaTimeInForce.Day,
      status: AlpacaOrderStatus.Held,
      extendedHours: false,
      observedAt: at,
    },
  ],
})

describePostgres('Wave 2B Alpaca submit WriterFence release and durable submit lease', () => {
  let template: PostgresTestTemplate
  let db: PostgresTestDatabase | undefined
  let mainRuntime: ReturnType<typeof makeMainRuntime> | undefined
  let contenderRuntime: ReturnType<typeof makeContenderRuntime> | undefined

  beforeAll(async () => {
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const migrateRuntime = ManagedRuntime.make(
        PostgresClientLive(makeConfig(url)).pipe(Layer.provideMerge(NodeServices.layer)),
      )
      try {
        await migrateRuntime.runPromise(postgresMigrations)
      } finally {
        await migrateRuntime.dispose()
      }
    })
  }, 60_000)

  afterEach(async () => {
    await contenderRuntime?.dispose()
    await mainRuntime?.dispose()
    contenderRuntime = undefined
    mainRuntime = undefined
    await db?.dispose()
    db = undefined
  })

  afterAll(async () => {
    await template?.dispose()
  })

  test('holds mocked POST /v2/orders open for 2 s without blocking WriterFence (< 20 ms) while fencing reconcile and recover', async () => {
    db = await template.clone()
    mainRuntime = makeMainRuntime(db.url)
    contenderRuntime = makeContenderRuntime(db.url)
    const contender = contenderRuntime

    const sessionClock = makeRegularSessionClockService()
    const clock = currentUtcInstant.pipe(Effect.provideService(Clock.Clock, sessionClock))
    const brokerOrders: AlpacaOrder[] = []
    const { direct: reconcileBrokerRead, projected: brokerRead } = makeDynamicBrokerRead({
      now: clock,
      getOrders: () => brokerOrders,
    })
    const postEntered = await Effect.runPromise(Deferred.make<number>())
    const releasePost = await Effect.runPromise(Deferred.make<void>())
    const brokerOrderId = 'alpaca-wave2b-order-1'

    const outcome = await mainRuntime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const intents = yield* IntentStore
        const mutations = yield* MutationStore
        const { baseline, authority, intent, genHash, riskExpiresAt } = yield* seedExecutionFixture(
          reconcileBrokerRead,
          clock,
          'slow-2s',
        )

        const cache = makeBrokerStateCache(accountId, genHash)
        yield* cache.record(baseline)

        const program = Result.getOrThrow(
          makeExecutionProgram(authority, {
            brokerStateCache: cache,
            verifyBrokerStateVersion: (version, intentId, requireCryptoEntryFeeBound) =>
              verifyBrokerStateVersion(sql, accountId, version, intentId, requireCryptoEntryFeeBound),
            brokerRead,
            brokerMutation: {
              submit: (submittedIntent) =>
                Effect.gen(function* () {
                  const enteredMs = Date.now()
                  yield* Deferred.succeed(postEntered, enteredMs)
                  // Hold POST /v2/orders open for 2 s (> 1 s mutationConsistencyDelayMs).
                  yield* Deferred.await(releasePost)
                  const remainingMs = 2_000 - (Date.now() - enteredMs)
                  if (remainingMs > 0) yield* Effect.sleep(remainingMs)
                  const acceptedAt = yield* clock
                  const request = Result.getOrThrow(orderRequestBody(submittedIntent))
                  const requestHash = Result.getOrThrow(canonicalHashV1Result(request))
                  const order = makeAcceptedOrder(submittedIntent, brokerOrderId, acceptedAt)
                  if (!brokerOrders.some((existing) => existing.brokerOrderId === brokerOrderId)) {
                    brokerOrders.push(order)
                  }
                  return {
                    requestHash,
                    order,
                    evidence: {
                      requestId: 'req-submit-2s',
                      status: 200,
                      contentHash: Result.getOrThrow(canonicalHashV1Result({ order })),
                      observedAt: acceptedAt,
                    },
                  }
                }),
              cancel: () => Effect.die(new Error('unexpected cancel')),
            },
            intentStore: intents,
            mutationStore: mutations,
            writerFence: fence,
            persistedCapitalGrants: {
              lockForSubmit: () => Effect.die(new Error('unexpected live grant lock')),
              read: () => Effect.die(new Error('unexpected live grant read')),
            },
            riskPolicy,
            readFinalExecutionRiskContext: (at, committedIntentId) =>
              readFinalExecutionRiskContext(sql, accountId, at, undefined, committedIntentId),
            currentUtcInstant: clock,
          }),
        )

        // Warm the contender pool & advisory lock path before measuring WriterFence contention latency.
        yield* Effect.promise(() =>
          contender.runPromise(
            Effect.gen(function* () {
              const cSql = yield* PgClient.PgClient
              yield* (yield* WriterFence).transaction(cSql`INSERT INTO public.wave2b_contender_probe VALUES (0)`)
            }),
          ),
        )

        const submitFiber = yield* program
          .submit(intent.intentId, 1_000, riskExpiresAt)
          .pipe(Effect.forkChild({ startImmediately: true }))

        const enteredAtMs = yield* Deferred.await(postEntered).pipe(
          Effect.raceFirst(
            Fiber.join(submitFiber).pipe(
              Effect.flatMap((unexpected) =>
                Effect.die(new Error(`submit finished before entering POST: ${JSON.stringify(unexpected)}`)),
              ),
            ),
          ),
        )

        // Wait past 1_000 ms mutationConsistencyDelayMs while POST /v2/orders remains open for 2 s.
        yield* Effect.sleep('1100 millis')

        // 1. Durable submit lease row exists in public.intent_submit_leases with TTL > 30 s.
        const sessionNow = yield* clock
        const leaseRows = yield* sql<{ readonly intent_id: string; readonly lease_expires_at: string }>`
            SELECT
              intent_id,
              to_char(lease_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS lease_expires_at
            FROM public.intent_submit_leases
            WHERE intent_id = ${intent.intentId}
          `
        expect(leaseRows).toHaveLength(1)
        expect(Date.parse(leaseRows[0]!.lease_expires_at) - Date.parse(sessionNow)).toBeGreaterThan(30_000)

        // 2. Concurrent WriterFence write from a separate connection succeeds in < 20 ms!
        const writeLatencyMs = yield* Effect.promise(() =>
          contender.runPromise(
            Effect.gen(function* () {
              const cSql = yield* PgClient.PgClient
              const cFence = yield* WriterFence
              const start = performance.now()
              yield* cFence.transaction(cSql`INSERT INTO public.wave2b_contender_probe VALUES (1)`)
              return performance.now() - start
            }),
          ),
        )
        expect(writeLatencyMs).toBeLessThan(20)

        // 3. Concurrent reconcile (> 1 s past SUBMIT_STARTED, no order yet at Alpaca) emits NO Mutation discrepancy and NO kill switch!
        const midFlightReconcile = yield* runOnce.pipe(
          Effect.provideService(BrokerRead, reconcileBrokerRead),
          Effect.provideService(ReconciliationClock, clock),
        )
        expect(midFlightReconcile.report.metrics.oldestUnknownMutationAgeMs).toBeGreaterThanOrEqual(1_000)
        expect(midFlightReconcile.report.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(
          midFlightReconcile.report.reconciliation.discrepancies.some((d) => d.kind === DiscrepancyKind.Mutation),
        ).toBe(false)
        expect(midFlightReconcile.report.reconciliation.discrepancies).toHaveLength(0)
        expect(midFlightReconcile.riskContext.authority?.effective).toBe(Authority.Execution)
        expect(midFlightReconcile.riskContext.authority?.kill).toBe(KillState.Clear)

        // 4. Positive broker order match arriving before TX 3 is accepted immediately with zero Order/Mutation discrepancies!
        const visibleAt = yield* clock
        brokerOrders.push(makeAcceptedOrder(intent, brokerOrderId, visibleAt))
        const midFlightPositiveMatch = yield* runOnce.pipe(
          Effect.provideService(BrokerRead, reconcileBrokerRead),
          Effect.provideService(ReconciliationClock, clock),
        )
        expect(midFlightPositiveMatch.report.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(midFlightPositiveMatch.report.reconciliation.discrepancies).toHaveLength(0)

        // 5. Concurrent recover (> 1 s past SUBMIT_STARTED) defers with RecoveryTooEarly and emits NO SUBMIT_UNKNOWN!
        const recoverExit = yield* program.recover(intent.intentId, MutationOperation.Submit).pipe(Effect.exit)
        expect(Exit.isFailure(recoverExit)).toBe(true)
        const recoverFailure = Exit.isFailure(recoverExit) ? recoverExit.cause.reasons[0] : undefined
        expect(recoverFailure?._tag).toBe('Fail')
        if (recoverFailure?._tag === 'Fail') {
          expect(recoverFailure.error).toBeInstanceOf(ExecutionError)
          expect((recoverFailure.error as ExecutionError).failure).toBe(ExecutionFailure.RecoveryTooEarly)
        }
        const eventsMidFlight = yield* sql<{ readonly event_type: string }>`
            SELECT event_type FROM mutation_events WHERE intent_id = ${intent.intentId} ORDER BY sequence
          `
        expect(eventsMidFlight.map((row) => row.event_type)).toEqual(['SUBMIT_STARTED'])

        // 6. Release POST /v2/orders after >= 2 s total open duration -> TX 3 commits SUBMIT_ACCEPTED and deletes lease.
        yield* Deferred.succeed(releasePost, undefined)
        const accepted = yield* Fiber.join(submitFiber)
        const totalSubmitElapsedMs = Date.now() - enteredAtMs
        expect(totalSubmitElapsedMs).toBeGreaterThanOrEqual(1_950)
        expect(accepted.eventType).toBe(MutationEventType.SubmitAccepted)
        expect(accepted.brokerOrderId).toBe(brokerOrderId)

        const remainingLeases = yield* sql`
            SELECT intent_id FROM public.intent_submit_leases WHERE intent_id = ${intent.intentId}
          `
        expect(remainingLeases).toEqual([])

        const [intentStateRow] = yield* sql<{ readonly state: string }>`
            SELECT state FROM intents WHERE intent_id = ${intent.intentId}
          `
        expect(intentStateRow?.state).toBe(IntentState.Acknowledged)

        // 7. Verify 0177 enforce_intent_transition() trigger remains untouched and enforces transitions.
        const illegalTransition = yield* sql`
            UPDATE intents
            SET state = 'IO_STARTED', state_version = state_version + 1, updated_at = updated_at + interval '1 millisecond'
            WHERE intent_id = ${intent.intentId}
          `.pipe(Effect.result)
        expect(Result.isFailure(illegalTransition)).toBe(true)

        return { writeLatencyMs, totalSubmitElapsedMs }
      }).pipe(Effect.provideService(Clock.Clock, sessionClock)),
    )

    expect(outcome.writeLatencyMs).toBeLessThan(20)
    expect(outcome.totalSubmitElapsedMs).toBeGreaterThanOrEqual(1_950)
  }, 30_000)

  test('runs broker preflight (assetBySymbol) outside WriterFence so concurrent writes complete in < 20 ms', async () => {
    db = await template.clone()
    mainRuntime = makeMainRuntime(db.url)
    contenderRuntime = makeContenderRuntime(db.url)
    const contender = contenderRuntime

    const sessionClock = makeRegularSessionClockService()
    const clock = currentUtcInstant.pipe(Effect.provideService(Clock.Clock, sessionClock))
    const brokerOrders: AlpacaOrder[] = []
    const preflightEntered = await Effect.runPromise(Deferred.make<void>())
    const releasePreflight = await Effect.runPromise(Deferred.make<void>())
    const { direct: reconcileBrokerRead, projected: brokerRead } = makeDynamicBrokerRead({
      now: clock,
      getOrders: () => brokerOrders,
      onAssetBySymbol: () =>
        Deferred.succeed(preflightEntered, undefined).pipe(Effect.andThen(Deferred.await(releasePreflight))),
    })

    await mainRuntime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const intents = yield* IntentStore
        const mutations = yield* MutationStore
        const { baseline, authority, intent, genHash, riskExpiresAt } = yield* seedExecutionFixture(
          reconcileBrokerRead,
          clock,
          'preflight',
        )

        const cache = makeBrokerStateCache(accountId, genHash)
        yield* cache.record(baseline)

        const program = Result.getOrThrow(
          makeExecutionProgram(authority, {
            brokerStateCache: cache,
            verifyBrokerStateVersion: (version, intentId, requireCryptoEntryFeeBound) =>
              verifyBrokerStateVersion(sql, accountId, version, intentId, requireCryptoEntryFeeBound),
            brokerRead,
            brokerMutation: {
              submit: (submittedIntent) =>
                clock.pipe(
                  Effect.map((acceptedAt) => {
                    const request = Result.getOrThrow(orderRequestBody(submittedIntent))
                    const requestHash = Result.getOrThrow(canonicalHashV1Result(request))
                    const order = makeAcceptedOrder(submittedIntent, 'alpaca-preflight-order', acceptedAt)
                    brokerOrders.push(order)
                    return {
                      requestHash,
                      order,
                      evidence: {
                        requestId: 'req-preflight-submit',
                        status: 200,
                        contentHash: Result.getOrThrow(canonicalHashV1Result({ order })),
                        observedAt: acceptedAt,
                      },
                    }
                  }),
                ),
              cancel: () => Effect.die(new Error('unexpected cancel')),
            },
            intentStore: intents,
            mutationStore: mutations,
            writerFence: fence,
            persistedCapitalGrants: {
              lockForSubmit: () => Effect.die(new Error('unexpected live grant lock')),
              read: () => Effect.die(new Error('unexpected live grant read')),
            },
            riskPolicy,
            readFinalExecutionRiskContext: (at, committedIntentId) =>
              readFinalExecutionRiskContext(sql, accountId, at, undefined, committedIntentId),
            currentUtcInstant: clock,
          }),
        )

        // Warm contender pool.
        yield* Effect.promise(() =>
          contender.runPromise(
            Effect.gen(function* () {
              const cSql = yield* PgClient.PgClient
              yield* (yield* WriterFence).transaction(cSql`INSERT INTO public.wave2b_contender_probe VALUES (0)`)
            }),
          ),
        )

        const submitFiber = yield* program
          .submit(intent.intentId, 1_000, riskExpiresAt)
          .pipe(Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(preflightEntered).pipe(
          Effect.raceFirst(
            Fiber.join(submitFiber).pipe(
              Effect.flatMap((unexpected) =>
                Effect.die(new Error(`submit finished before entering preflight: ${JSON.stringify(unexpected)}`)),
              ),
            ),
          ),
        )

        const writeLatencyMs = yield* Effect.promise(() =>
          contender.runPromise(
            Effect.gen(function* () {
              const cSql = yield* PgClient.PgClient
              const cFence = yield* WriterFence
              const start = performance.now()
              yield* cFence.transaction(cSql`INSERT INTO public.wave2b_contender_probe VALUES (1)`)
              return performance.now() - start
            }),
          ),
        )
        expect(writeLatencyMs).toBeLessThan(20)

        yield* Deferred.succeed(releasePreflight, undefined)
        const accepted = yield* Fiber.join(submitFiber)
        expect(accepted.eventType).toBe(MutationEventType.SubmitAccepted)
      }).pipe(Effect.provideService(Clock.Clock, sessionClock)),
    )
  }, 30_000)

  test('after submit lease expires without TX 3 outcome, reconcile flags Mutation discrepancy and recover converges cleanly', async () => {
    db = await template.clone()
    mainRuntime = makeMainRuntime(db.url)

    const sessionClock = makeRegularSessionClockService()
    const clock = currentUtcInstant.pipe(Effect.provideService(Clock.Clock, sessionClock))
    const brokerOrders: AlpacaOrder[] = []
    const { direct: reconcileBrokerRead, projected: brokerRead } = makeDynamicBrokerRead({
      now: clock,
      getOrders: () => brokerOrders,
    })
    const postEntered = await Effect.runPromise(Deferred.make<void>())
    const brokerOrderId = 'alpaca-wave2b-recovered-1'

    await mainRuntime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const intents = yield* IntentStore
        const mutations = yield* MutationStore
        const { baseline, authority, intent, genHash, riskExpiresAt } = yield* seedExecutionFixture(
          reconcileBrokerRead,
          clock,
          'expiry-recovery',
        )

        const cache = makeBrokerStateCache(accountId, genHash)
        yield* cache.record(baseline)

        const shortLeaseMs = 1_500
        const program = Result.getOrThrow(
          makeExecutionProgram(authority, {
            submitLeaseDurationMs: shortLeaseMs,
            brokerStateCache: cache,
            verifyBrokerStateVersion: (version, intentId, requireCryptoEntryFeeBound) =>
              verifyBrokerStateVersion(sql, accountId, version, intentId, requireCryptoEntryFeeBound),
            brokerRead,
            brokerMutation: {
              submit: (submittedIntent) =>
                Effect.gen(function* () {
                  // Simulate Alpaca accepting the order right before our process crashes mid-HTTP (never reaching TX 3).
                  const acceptedAt = yield* clock
                  brokerOrders.push(makeAcceptedOrder(submittedIntent, brokerOrderId, acceptedAt))
                  yield* Deferred.succeed(postEntered, undefined)
                  return yield* Effect.never
                }),
              cancel: () => Effect.die(new Error('unexpected cancel')),
            },
            intentStore: intents,
            mutationStore: mutations,
            writerFence: fence,
            persistedCapitalGrants: {
              lockForSubmit: () => Effect.die(new Error('unexpected live grant lock')),
              read: () => Effect.die(new Error('unexpected live grant read')),
            },
            riskPolicy,
            readFinalExecutionRiskContext: (at, committedIntentId) =>
              readFinalExecutionRiskContext(sql, accountId, at, undefined, committedIntentId),
            currentUtcInstant: clock,
          }),
        )

        const submitFiber = yield* program
          .submit(intent.intentId, 1_000, riskExpiresAt)
          .pipe(Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(postEntered).pipe(
          Effect.raceFirst(
            Fiber.join(submitFiber).pipe(
              Effect.flatMap((unexpected) =>
                Effect.die(new Error(`submit finished before entering POST: ${JSON.stringify(unexpected)}`)),
              ),
            ),
          ),
        )
        // Simulate process crash during unlocked POST /v2/orders (before TX 3).
        yield* Fiber.interrupt(submitFiber)

        // Wait past 1_000ms consistencyDelayMs while still inside the 1_500ms lease -> recover still fenced!
        yield* Effect.sleep('1100 millis')
        const beforeExpiry = yield* program.recover(intent.intentId, MutationOperation.Submit).pipe(Effect.result)
        expect(Result.isFailure(beforeExpiry)).toBe(true)
        if (Result.isFailure(beforeExpiry)) {
          expect(beforeExpiry.failure).toBeInstanceOf(ExecutionError)
          expect((beforeExpiry.failure as ExecutionError).failure).toBe(ExecutionFailure.RecoveryTooEarly)
        }

        // Wait past the 1_500ms lease expiry -> reconcile flags Mutation discrepancy and recover converges!
        yield* Effect.sleep('600 millis')
        const expiredReconcile = yield* runOnce.pipe(
          Effect.provideService(BrokerRead, reconcileBrokerRead),
          Effect.provideService(ReconciliationClock, clock),
        )
        expect(expiredReconcile.report.reconciliation.status).toBe(ReconciliationStatus.Discrepancy)
        expect(
          expiredReconcile.report.reconciliation.discrepancies.some((d) => d.kind === DiscrepancyKind.Mutation),
        ).toBe(true)

        const recovered = yield* program.recover(intent.intentId, MutationOperation.Submit)
        expect(recovered.eventType).toBe(MutationEventType.RecoveryFound)
        expect(recovered.brokerOrderId).toBe(brokerOrderId)

        // Expired lease row is atomically cleaned up and intent state converged to ACKNOWLEDGED.
        expect(
          yield* sql`SELECT intent_id FROM public.intent_submit_leases WHERE intent_id = ${intent.intentId}`,
        ).toEqual([])
        expect(yield* sql`SELECT state FROM intents WHERE intent_id = ${intent.intentId}`).toEqual([
          { state: IntentState.Acknowledged },
        ])

        const postRecoveryEvents = yield* sql<{ readonly event_type: string }>`
            SELECT event_type FROM mutation_events WHERE intent_id = ${intent.intentId} ORDER BY sequence
          `
        expect(postRecoveryEvents.map((row) => row.event_type)).toEqual([
          'SUBMIT_STARTED',
          'SUBMIT_UNKNOWN',
          'RECOVERY_FOUND',
        ])
      }).pipe(Effect.provideService(Clock.Clock, sessionClock)),
    )
  }, 30_000)

  test('rechecks renewed submit lease atomically inside recovery WriterFence so TX 2 renewal blocks SUBMIT_UNKNOWN', async () => {
    db = await template.clone()
    mainRuntime = makeMainRuntime(db.url)

    const sessionClock = makeRegularSessionClockService()
    const clock = currentUtcInstant.pipe(Effect.provideService(Clock.Clock, sessionClock))
    const brokerOrders: AlpacaOrder[] = []
    const preflightEntered = await Effect.runPromise(Deferred.make<void>())
    const releasePreflight = await Effect.runPromise(Deferred.make<void>())
    const postEntered = await Effect.runPromise(Deferred.make<void>())
    const releasePost = await Effect.runPromise(Deferred.make<void>())
    const brokerOrderId = 'alpaca-wave2b-renewed-lease-1'

    const { direct: reconcileBrokerRead, projected: brokerRead } = makeDynamicBrokerRead({
      now: clock,
      getOrders: () => brokerOrders,
      onAssetBySymbol: () =>
        Deferred.succeed(preflightEntered, undefined).pipe(Effect.andThen(Deferred.await(releasePreflight))),
    })

    await mainRuntime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const intents = yield* IntentStore
        const mutations = yield* MutationStore
        const { baseline, authority, intent, genHash, riskExpiresAt } = yield* seedExecutionFixture(
          reconcileBrokerRead,
          clock,
          'atomic-recovery-lease',
        )

        const cache = makeBrokerStateCache(accountId, genHash)
        yield* cache.record(baseline)

        // Wrap readSubmitLease so that after recovery observes an expired initial lease outside
        // WriterFence, TX 2 runs to completion (renewing the real PostgreSQL lease and entering
        // POST /v2/orders) right before markInterruptedStart acquires WriterFence.
        const readLease = mutations.readSubmitLease
        if (readLease === undefined)
          return yield* Effect.die(new Error('MutationStoreLive must expose readSubmitLease'))
        const racingMutations = {
          ...mutations,
          readSubmitLease: (id: string) =>
            readLease(id).pipe(
              Effect.tap(() =>
                Deferred.succeed(releasePreflight, undefined).pipe(Effect.andThen(Deferred.await(postEntered))),
              ),
            ),
        }

        const submitProgram = Result.getOrThrow(
          makeExecutionProgram(authority, {
            brokerStateCache: cache,
            verifyBrokerStateVersion: (version, intentId, requireCryptoEntryFeeBound) =>
              verifyBrokerStateVersion(sql, accountId, version, intentId, requireCryptoEntryFeeBound),
            brokerRead,
            brokerMutation: {
              submit: (submittedIntent) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(postEntered, undefined)
                  yield* Deferred.await(releasePost)
                  const acceptedAt = yield* clock
                  const request = Result.getOrThrow(orderRequestBody(submittedIntent))
                  const requestHash = Result.getOrThrow(canonicalHashV1Result(request))
                  const order = makeAcceptedOrder(submittedIntent, brokerOrderId, acceptedAt)
                  brokerOrders.push(order)
                  return {
                    requestHash,
                    order,
                    evidence: {
                      requestId: 'req-renewed-lease-submit',
                      status: 200,
                      contentHash: Result.getOrThrow(canonicalHashV1Result({ order })),
                      observedAt: acceptedAt,
                    },
                  }
                }),
              cancel: () => Effect.die(new Error('unexpected cancel')),
            },
            intentStore: intents,
            mutationStore: mutations,
            writerFence: fence,
            persistedCapitalGrants: {
              lockForSubmit: () => Effect.die(new Error('unexpected live grant lock')),
              read: () => Effect.die(new Error('unexpected live grant read')),
            },
            riskPolicy,
            readFinalExecutionRiskContext: (at, committedIntentId) =>
              readFinalExecutionRiskContext(sql, accountId, at, undefined, committedIntentId),
            currentUtcInstant: clock,
          }),
        )

        const recoveryProgram = Result.getOrThrow(
          makeExecutionProgram(authority, {
            brokerStateCache: cache,
            verifyBrokerStateVersion: (version, intentId, requireCryptoEntryFeeBound) =>
              verifyBrokerStateVersion(sql, accountId, version, intentId, requireCryptoEntryFeeBound),
            brokerRead,
            brokerMutation: {
              submit: () => Effect.die(new Error('unexpected submit')),
              cancel: () => Effect.die(new Error('unexpected cancel')),
            },
            intentStore: intents,
            mutationStore: racingMutations,
            writerFence: fence,
            persistedCapitalGrants: {
              lockForSubmit: () => Effect.die(new Error('unexpected live grant lock')),
              read: () => Effect.die(new Error('unexpected live grant read')),
            },
            riskPolicy,
            readFinalExecutionRiskContext: (at, committedIntentId) =>
              readFinalExecutionRiskContext(sql, accountId, at, undefined, committedIntentId),
            currentUtcInstant: clock,
          }),
        )

        const submitFiber = yield* submitProgram
          .submit(intent.intentId, 1_000, riskExpiresAt)
          .pipe(Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(preflightEntered).pipe(
          Effect.raceFirst(
            Fiber.join(submitFiber).pipe(
              Effect.flatMap((unexpected) =>
                Effect.die(new Error(`submit finished before preflight: ${JSON.stringify(unexpected)}`)),
              ),
            ),
          ),
        )

        // Wait past 1_000 ms consistency delay and simulate TX 1's initial lease having expired during preflight.
        yield* Effect.sleep('1100 millis')
        const expiredInitialAt = new Date(Date.parse(yield* clock) - 100).toISOString()
        yield* sql`
            UPDATE public.intent_submit_leases
            SET lease_expires_at = ${expiredInitialAt}::timestamptz
            WHERE intent_id = ${intent.intentId}
          `

        // Recovery reads the expired initial lease, yields while TX 2 renews the lease and starts POST /v2/orders,
        // then enters markInterruptedStart WriterFence -> MUST fail atomically with RecoveryTooEarly!
        const recoverResult = yield* recoveryProgram
          .recover(intent.intentId, MutationOperation.Submit)
          .pipe(Effect.result)
        expect(Result.isFailure(recoverResult)).toBe(true)
        if (Result.isFailure(recoverResult)) {
          expect(recoverResult.failure).toBeInstanceOf(ExecutionError)
          expect((recoverResult.failure as ExecutionError).failure).toBe(ExecutionFailure.RecoveryTooEarly)
          expect((recoverResult.failure as ExecutionError).eligibleAt).toBeDefined()
        }

        // TX 2's renewed lease row is still intact and ZERO SUBMIT_UNKNOWN events were written.
        const renewedRows = yield* sql<{ readonly lease_expires_at: string }>`
            SELECT to_char(lease_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS lease_expires_at
            FROM public.intent_submit_leases
            WHERE intent_id = ${intent.intentId}
          `
        expect(renewedRows).toHaveLength(1)
        expect(Date.parse(renewedRows[0]!.lease_expires_at)).toBeGreaterThan(Date.parse(yield* clock) + 30_000)

        const midEvents = yield* sql<{ readonly event_type: string }>`
            SELECT event_type FROM mutation_events WHERE intent_id = ${intent.intentId} ORDER BY sequence
          `
        expect(midEvents.map((row) => row.event_type)).toEqual(['SUBMIT_STARTED'])

        // Release POST /v2/orders -> TX 3 commits SUBMIT_ACCEPTED normally and cleans up the renewed lease.
        yield* Deferred.succeed(releasePost, undefined)
        const accepted = yield* Fiber.join(submitFiber)
        expect(accepted.eventType).toBe(MutationEventType.SubmitAccepted)
        expect(accepted.brokerOrderId).toBe(brokerOrderId)
        expect(
          yield* sql`SELECT intent_id FROM public.intent_submit_leases WHERE intent_id = ${intent.intentId}`,
        ).toEqual([])
      }).pipe(Effect.provideService(Clock.Clock, sessionClock)),
    )
  }, 30_000)

  test('allowPositiveLeaseRecovery commits SUBMIT_UNKNOWN + RECOVERY_FOUND in one Postgres WriterFence transaction and late POST timeout replays cleanly', async () => {
    db = await template.clone()
    mainRuntime = makeMainRuntime(db.url)

    const sessionClock = makeRegularSessionClockService()
    const clock = currentUtcInstant.pipe(Effect.provideService(Clock.Clock, sessionClock))
    const brokerOrders: AlpacaOrder[] = []
    const postEntered = await Effect.runPromise(Deferred.make<void>())
    const releaseTimedOutPost = await Effect.runPromise(Deferred.make<void>())
    const brokerOrderId = 'alpaca-wave2b-positive-lease-1'

    const { direct: reconcileBrokerRead, projected: brokerRead } = makeDynamicBrokerRead({
      now: clock,
      getOrders: () => brokerOrders,
    })

    await mainRuntime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const intents = yield* IntentStore
        const mutations = yield* MutationStore
        const { baseline, authority, intent, genHash, riskExpiresAt } = yield* seedExecutionFixture(
          reconcileBrokerRead,
          clock,
          'positive-lease-single-fence',
        )

        const cache = makeBrokerStateCache(accountId, genHash)
        yield* cache.record(baseline)

        const submitProgram = Result.getOrThrow(
          makeExecutionProgram(authority, {
            brokerStateCache: cache,
            verifyBrokerStateVersion: (version, intentId, requireCryptoEntryFeeBound) =>
              verifyBrokerStateVersion(sql, accountId, version, intentId, requireCryptoEntryFeeBound),
            brokerRead,
            brokerMutation: {
              submit: (submittedIntent) =>
                Effect.gen(function* () {
                  const acceptedAt = yield* clock
                  const order: AlpacaOrder = {
                    ...makeAcceptedOrder(submittedIntent, brokerOrderId, acceptedAt),
                    status: AlpacaOrderStatus.Filled,
                    filledQuantityAtoms: submittedIntent.quantityAtoms,
                    filledAveragePriceMicros: '200000000',
                  }
                  brokerOrders.push(order)
                  yield* Deferred.succeed(postEntered, undefined)
                  yield* Deferred.await(releaseTimedOutPost)
                  return yield* unknownOutcome({
                    operation: MutationOperation.Submit,
                    message: 'simulated late POST timeout after CloseOnly positive lease recovery',
                  })
                }),
              cancel: () => Effect.die(new Error('unexpected cancel')),
            },
            intentStore: intents,
            mutationStore: mutations,
            writerFence: fence,
            persistedCapitalGrants: {
              lockForSubmit: () => Effect.die(new Error('unexpected live grant lock')),
              read: () => Effect.die(new Error('unexpected live grant read')),
            },
            riskPolicy,
            readFinalExecutionRiskContext: (at, committedIntentId) =>
              readFinalExecutionRiskContext(sql, accountId, at, undefined, committedIntentId),
            currentUtcInstant: clock,
          }),
        )

        let recoveryOuterFenceTransactions = 0
        const trackedFence = {
          check: fence.check,
          transaction: <A, E, R>(
            effect: Effect.Effect<A, E, R>,
            finalize?: (prepared: A) => Effect.Effect<A, E, R> | undefined,
          ) => {
            recoveryOuterFenceTransactions += 1
            return fence.transaction(effect, finalize)
          },
        }

        const closeOnlyRecoveryProgram = Result.getOrThrow(
          makeExecutionProgram(authority, {
            brokerStateCache: cache,
            verifyBrokerStateVersion: (version, intentId, requireCryptoEntryFeeBound) =>
              verifyBrokerStateVersion(sql, accountId, version, intentId, requireCryptoEntryFeeBound),
            brokerRead,
            brokerMutation: {
              submit: () => Effect.die(new Error('unexpected submit')),
              cancel: () => Effect.die(new Error('unexpected cancel')),
            },
            intentStore: intents,
            mutationStore: mutations,
            writerFence: trackedFence,
            allowPositiveLeaseRecovery: true,
            persistedCapitalGrants: {
              lockForSubmit: () => Effect.die(new Error('unexpected live grant lock')),
              read: () => Effect.die(new Error('unexpected live grant read')),
            },
            riskPolicy,
            readFinalExecutionRiskContext: (at, committedIntentId) =>
              readFinalExecutionRiskContext(sql, accountId, at, undefined, committedIntentId),
            currentUtcInstant: clock,
          }),
        )

        const submitFiber = yield* submitProgram
          .submit(intent.intentId, 1_000, riskExpiresAt)
          .pipe(Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(postEntered)
        yield* Effect.sleep('1100 millis')

        const recovered = yield* closeOnlyRecoveryProgram.recover(intent.intentId, MutationOperation.Submit)
        expect(recovered.eventType).toBe(MutationEventType.RecoveryFound)
        expect(recovered.brokerOrderId).toBe(brokerOrderId)
        expect(recoveryOuterFenceTransactions).toBe(1)

        expect(
          yield* sql`SELECT intent_id FROM public.intent_submit_leases WHERE intent_id = ${intent.intentId}`,
        ).toEqual([])
        const events = yield* sql<{ readonly event_type: string }>`
            SELECT event_type FROM mutation_events WHERE intent_id = ${intent.intentId} ORDER BY sequence
          `
        expect(events.map((row) => row.event_type)).toEqual(['SUBMIT_STARTED', 'SUBMIT_UNKNOWN', 'RECOVERY_FOUND'])

        // Release the timed-out POST -> TX 3 submitUnknown replays RECOVERY_FOUND cleanly without conflict.
        yield* Deferred.succeed(releaseTimedOutPost, undefined)
        const submitOutcome = yield* Fiber.join(submitFiber)
        expect(submitOutcome.eventType).toBe(MutationEventType.RecoveryFound)
        expect(submitOutcome.eventId).toBe(recovered.eventId)
        expect(submitOutcome.brokerOrderId).toBe(brokerOrderId)
      }).pipe(Effect.provideService(Clock.Clock, sessionClock)),
    )
  }, 30_000)
})
