import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Cause, Effect, Exit, Layer, ManagedRuntime, Option, Redacted, Result } from 'effect'
import type { SqlClient } from 'effect/sql'

import {
  AccountStatus,
  accountConfigurationObservationSchemaVersion,
  accountConfigurationObservationSource,
  AssetClass,
  AssetExchange,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type Account,
  type Order,
  type Position,
  type ReadEvidence,
} from '../../broker/alpaca/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../../broker/identity'
import { BrokerAccess, grantedCapitalAuthority, makeExecutionAuthority } from '../../execution/authority'
import {
  brokerAssetFixture,
  cachedBrokerStateFixture,
  submissionProjectionFixture,
} from '../../execution/broker-state-cache.fixture'
import { IntentState, OrderSide, OrderType, RiskOutcome, TimeInForce, type Intent } from '../../execution/contracts'
import { makeV8PaperExecutionRiskPolicy } from '../../execution/risk-policy'
import { authorizeFinalBrokerSubmit, type ExecutionProgramDependencies } from '../../execution/runtime-program'
import {
  defaultBaynFeatureFlags,
  entryFeatureFlagsVersion,
  formatRecordedEntryFeatureFlags,
  resolveBaynFeatureFlagsOverride,
} from '../../feature-flags/catalog'
import { canonicalHashV1Result } from '../../hash'
import { isRegisteredJevProtocolVersion } from '../../jev/protocol-registry'
import { v60OrderFlowEquityPolicyHash, v61EquityPolicyHash, v62EquityPolicyHash } from '../../jev/protocol-schema'
import { baynTestPostgresUrl } from '../../test-environment.test-support'
import { resetAndMigratePostgresSchema } from '../../testing/postgres-schema.test-support'
import { readFinalExecutionRiskContext } from './risk-context'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe

type EvidenceSource = 'metadata' | 'raw-document'

const evidenceSources: readonly EvidenceSource[] = ['metadata', 'raw-document']

const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const observedAt = '2026-12-29T17:20:00.000Z'
const regularEquityCloseAt = '2026-12-29T21:00:00.000Z'
const expiresAt = '2026-12-29T18:00:00.000Z'
const intentId = 'a'.repeat(64)
const siblingIntentId = '9'.repeat(64)
const cycleId = 'b'.repeat(64)
const cycleDecisionHash = 'c'.repeat(64)
const strategyDecisionHash = 'd'.repeat(64)
const authorityGenerationHash = '1'.repeat(64)
const valuationId = '2'.repeat(64)
const sourceHash = '3'.repeat(64)
const qualificationRunId = '4'.repeat(64)
const strategyProtocolHash = '5'.repeat(64)
const executionModelHash = '6'.repeat(64)
const calendarHash = '7'.repeat(64)
const snapshotId = '8'.repeat(64)
const riskDecisionId = 'f'.repeat(64)

const v8Policy = Result.getOrThrow(
  makeV8PaperExecutionRiskPolicy(accountId, ['AAPL', 'AMD', 'META', 'MU', 'NVDA', 'QQQ']),
)
const v8PolicyHash = Result.getOrThrow(canonicalHashV1Result(v8Policy))

interface TestDecisionDocument {
  schemaVersion: string
  contentHash: string
  createdAt: string
  mode: string
  dispatchable: boolean
  orderedIntentIds: string[]
  riskBlock?: {
    reasonCodes: string[]
  }
  deltaRisk: {
    evaluation: { decision: { intentId: string; outcome: string } }
    facts: { state: { referencePriceMicros: string } }
  }[]
  bindings: {
    cycleId: string
    accountId: string
    authorityGenerationHash: string
    strategyDecisionHash: string
    policyHash: string
  }
  riskPolicy: {
    schemaVersion: string
  }
  strategyDecision: {
    schemaVersion: string
    featureFlags?: Record<string, unknown>
    exitPolicy?: {
      plans: Record<string, { levels: { source: { tag: string } } }>
    }
    evidence: {
      observation: {
        protocol: {
          schemaVersion: string
          equityPolicyHash: string
        }
        xenonFilledSymbols?: string[]
      }
    }
  }
}

const makeV62Authority = () => {
  const identity = Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      accountId,
    }),
  )
  const authority = Result.getOrThrow(
    makeExecutionAuthority({
      brokerIdentity: identity,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: grantedCapitalAuthority(authorityGenerationHash),
      strategy: {
        name: 'jev',
        behaviorHash: '2'.repeat(64),
        parameterHash: '3'.repeat(64),
        parameterSchemaVersion: 'bayn.jev.protocol.v62',
      },
      observedAt,
    }),
  )
  if (authority.brokerAccess !== BrokerAccess.Mutation) throw new Error('expected mutation authority')
  return authority
}

const makeDocument = (overrides?: {
  readonly schemaVersion?: string
  readonly equityPolicyHash?: string
  readonly featureFlags?: Record<string, unknown> | undefined
  readonly referencePriceMicros?: string
  readonly exitPolicy?: TestDecisionDocument['strategyDecision']['exitPolicy']
  readonly xenonFilledSymbols?: string[]
}): TestDecisionDocument => ({
  schemaVersion: 'bayn.paper-cycle-decision.v2',
  contentHash: cycleDecisionHash,
  createdAt: observedAt,
  mode: 'PAPER',
  dispatchable: true,
  orderedIntentIds: [intentId],
  deltaRisk: [
    {
      evaluation: { decision: { intentId, outcome: RiskOutcome.Approved } },
      facts: { state: { referencePriceMicros: overrides?.referencePriceMicros ?? '100000000' } },
    },
  ],
  bindings: {
    cycleId,
    accountId,
    authorityGenerationHash,
    strategyDecisionHash,
    policyHash: v8PolicyHash,
  },
  riskPolicy: {
    schemaVersion: 'bayn.execution-risk-policy.v8',
  },
  strategyDecision: {
    schemaVersion: 'bayn.jev-entry-target.v7',
    ...(overrides !== undefined && 'featureFlags' in overrides
      ? overrides.featureFlags === undefined
        ? {}
        : { featureFlags: overrides.featureFlags }
      : {
          featureFlags: formatRecordedEntryFeatureFlags(
            resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true, xenonObservedRanking: false }),
          ),
        }),
    ...(overrides?.exitPolicy === undefined ? {} : { exitPolicy: overrides.exitPolicy }),
    evidence: {
      observation: {
        protocol: {
          schemaVersion: overrides?.schemaVersion ?? 'bayn.jev.protocol.v62',
          equityPolicyHash: overrides?.equityPolicyHash ?? v62EquityPolicyHash,
        },
        ...(overrides?.xenonFilledSymbols === undefined ? {} : { xenonFilledSymbols: overrides.xenonFilledSymbols }),
      },
    },
  },
})

const makeDeps = (
  sql: PgClient.PgClient,
  input: {
    readonly intent: Intent
    readonly equityMicros?: string
    readonly heldStopLimitMicros?: string
    readonly heldStopPriceMicros?: string
  },
): ExecutionProgramDependencies => {
  const account: Account = {
    cryptoStatus: null,
    cryptoFeeTier: null,
    cashReportingQuantumMicros: '1' as const,
    nonMarginableBuyingPowerMicros: '400000000000',
    shortingEnabled: true,
    id: accountId,
    status: AccountStatus.Active,
    currency: 'USD',
    cashMicros: input.equityMicros ?? '100000000000',
    equityMicros: input.equityMicros ?? '100000000000',
    lastEquityMicros: '100000000000',
    buyingPowerMicros: '400000000000',
    accountBlocked: false,
    tradingBlocked: false,
    tradeSuspendedByUser: false,
    observedAt,
  }
  const heldPosition: Position = {
    accountId,
    assetId: 'asset-nvda',
    symbol: 'NVDA',
    exchange: AssetExchange.Nasdaq,
    assetClass: AssetClass.UsEquity,
    side: PositionSide.Long,
    quantityAtoms: '760000000000',
    averageEntryPriceMicros: '100000000',
    costBasisMicros: '76000000000',
    marketPriceMicros: '100000000',
    marketValueMicros: '76000000000',
    unrealizedPnlMicros: '0',
    observedAt,
  }
  const heldOrders: readonly Order[] = [
    {
      accountId,
      brokerOrderId: 'stop-nvda',
      parentBrokerOrderId: 'parent-nvda',
      clientOrderId: 'stop-nvda-c',
      createdAt: observedAt,
      submittedAt: observedAt,
      assetId: 'asset-nvda',
      symbol: 'NVDA',
      assetClass: AssetClass.UsEquity,
      quantityAtoms: '760000000000',
      filledQuantityAtoms: '0',
      orderClass: OrderClass.Bracket,
      orderType: BrokerOrderType.StopLimit,
      side: BrokerOrderSide.Sell,
      timeInForce: BrokerTimeInForce.Day,
      status: OrderStatus.Held,
      extendedHours: false,
      stopPriceMicros: input.heldStopPriceMicros ?? '95100000',
      limitPriceMicros: input.heldStopLimitMicros ?? '95000000',
      observedAt,
    },
    {
      accountId,
      brokerOrderId: 'tp-nvda',
      parentBrokerOrderId: 'parent-nvda',
      clientOrderId: 'tp-nvda-c',
      createdAt: observedAt,
      submittedAt: observedAt,
      assetId: 'asset-nvda',
      symbol: 'NVDA',
      assetClass: AssetClass.UsEquity,
      quantityAtoms: '760000000000',
      filledQuantityAtoms: '0',
      orderClass: OrderClass.Bracket,
      orderType: BrokerOrderType.Limit,
      side: BrokerOrderSide.Sell,
      timeInForce: BrokerTimeInForce.Day,
      status: OrderStatus.New,
      extendedHours: false,
      limitPriceMicros: '115000000',
      observedAt,
    },
  ]
  const readEvidence: ReadEvidence = {
    requestId: 'v62-pg-readback',
    status: 200,
    contentHash: '4'.repeat(64),
    observedAt,
  }
  return {
    brokerStateCache: {
      record: () => Effect.void,
      invalidate: Effect.void,
      take: () => Effect.succeed(cachedBrokerStateFixture(account, [heldPosition], heldOrders)),
    },
    verifyBrokerStateVersion: () => Effect.succeed(null),
    brokerRead: submissionProjectionFixture({
      account: Effect.succeed({ value: account, evidence: readEvidence }),
      accountConfiguration: Effect.succeed({
        value: {
          schemaVersion: accountConfigurationObservationSchemaVersion,
          source: accountConfigurationObservationSource,
          requestHash: 'b'.repeat(64),
          fractionalTrading: true,
          noShorting: false,
          observedAt,
          normalizedResponseHash: 'c'.repeat(64),
        },
        evidence: readEvidence,
      }),
      assetBySymbol: (symbol) =>
        Effect.succeed({
          value: {
            ...brokerAssetFixture(symbol, observedAt),
            equityShort: { marginable: true, shortable: true, easyToBorrow: true },
          },
          evidence: readEvidence,
        }),
      positions: Effect.succeed({ value: [heldPosition], evidence: readEvidence }),
      orders: () => Effect.succeed({ value: heldOrders, evidence: readEvidence }),
      orderById: () => Effect.die('unused'),
      orderByClientId: () => Effect.die('unused'),
      feeActivities: () => Effect.die('unused'),
      fillActivities: () => Effect.die('unused'),
      marketCalendar: () => Effect.die('unused'),
    }),
    brokerMutation: {
      submit: () => Effect.die('unused'),
      cancel: () => Effect.die('unused'),
    },
    intentStore: {
      read: () =>
        Effect.succeed(
          Option.some({
            intent: { ...input.intent, state: IntentState.IoStarted },
            decision: {
              schemaVersion: 'bayn.paper-risk-decision.v1',
              decisionId: riskDecisionId,
              inputHash: '7'.repeat(64),
              intentId: input.intent.intentId,
              policyHash: v8PolicyHash,
              outcome: RiskOutcome.Approved,
              reasonCodes: [],
              decidedAt: observedAt,
              expiresAt,
            },
            stateVersion: 1,
            updatedAt: observedAt,
          }),
        ),
    } as unknown as ExecutionProgramDependencies['intentStore'],
    mutationStore: {
      authorizeSubmit: () => Effect.void,
    } as unknown as ExecutionProgramDependencies['mutationStore'],
    writerFence: { check: Effect.void, transaction: (effect) => effect },
    riskPolicy: v8Policy,
    // Strictly real PostgreSQL readback — never inject committed risk context fields.
    readFinalExecutionRiskContext: (at, committedEntryIntentId) =>
      readFinalExecutionRiskContext(sql, accountId, at, undefined, committedEntryIntentId),
    persistedCapitalGrants: {
      lockForSubmit: () => Effect.die('unused'),
      read: () => Effect.die('unused'),
    },
    currentUtcInstant: Effect.succeed(observedAt),
    entrySubmitExpiresAt: expiresAt,
    closeSubmitExpiresAt: expiresAt,
  }
}

const makeLongIntent = (): Intent => ({
  schemaVersion: 'bayn.execution-intent.v5',
  intentId,
  authorityGenerationHash,
  riskDecisionId,
  strategyName: 'jev',
  cycleId,
  decisionHash: strategyDecisionHash,
  policyHash: v8PolicyHash,
  accountId,
  clientOrderId: 'v62-pg-long',
  symbol: 'MU',
  side: OrderSide.Buy,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.Day,
  quantityAtoms: '1000000000',
  limitPriceMicros: '100000000',
  notionalLimitMicros: '100000000',
  state: IntentState.Approved,
  createdAt: observedAt,
  protection: {
    _tag: 'Bracket',
    profitLimitPriceMicros: '115000000',
    stopPriceMicros: '99500000',
    stopLimitPriceMicros: '99000000',
  },
})

const makeShortIntent = (): Intent => ({
  schemaVersion: 'bayn.execution-intent.v5',
  intentId,
  authorityGenerationHash,
  riskDecisionId,
  strategyName: 'jev',
  cycleId,
  decisionHash: strategyDecisionHash,
  policyHash: v8PolicyHash,
  accountId,
  clientOrderId: 'v62-pg-short',
  symbol: 'MU',
  side: OrderSide.Sell,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.Day,
  quantityAtoms: '1000000000',
  limitPriceMicros: '99900000',
  notionalLimitMicros: '99900000',
  state: IntentState.Approved,
  createdAt: observedAt,
  protection: {
    _tag: 'EquityShortBracket',
    stopPriceMicros: '101500000',
    stopLimitPriceMicros: '102000000',
    profitLimitPriceMicros: '92000000',
  },
})

class RollbackTestTransaction {}

type TestRuntime = ManagedRuntime.ManagedRuntime<
  PgClient.PgClient | SqlClient.SqlClient | NodeServices.NodeServices,
  unknown
>

const withRolledBackBase = <A, E>(
  runtime: TestRuntime,
  fn: (
    sql: PgClient.PgClient,
    seedDecision: (source: EvidenceSource, doc: TestDecisionDocument) => Effect.Effect<void, unknown>,
  ) => Effect.Effect<A, E>,
): Promise<A> =>
  runtime.runPromise(
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      let captured!: A
      const txExit = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            // Confirm tests run against real public tables (not pg_temp shadows that bypass entry_meta).
            yield* sql`ALTER TABLE public.autonomous_cycles DISABLE TRIGGER ALL`
            yield* sql`ALTER TABLE public.autonomous_cycle_shadow_decisions DISABLE TRIGGER ALL`
            yield* sql`ALTER TABLE public.execution_shadow_decision_metadata DISABLE TRIGGER ALL`
            yield* sql`ALTER TABLE public.intents DISABLE TRIGGER ALL`
            yield* sql`ALTER TABLE public.mutation_events DISABLE TRIGGER ALL`
            yield* sql`ALTER TABLE public.valuations DISABLE TRIGGER ALL`

            yield* sql`
              INSERT INTO public.valuations (
                valuation_id, schema_version, account_id, source_hash,
                cash_micros, long_market_value_micros, short_market_value_micros, equity_micros, as_of
              ) VALUES (
                ${valuationId}, 'bayn.paper-valuation.v1', ${accountId}, ${sourceHash},
                100000000000, 0, 0, 100000000000, ${observedAt}::timestamptz
              )
            `
            yield* sql`
              INSERT INTO public.autonomous_cycles (
                cycle_id, schema_version, identity_schema_version, strategy_name,
                qualification_run_id, strategy_protocol_hash, account_id, entry_attempt_ordinal,
                execution_policy_schema_version, execution_policy_hash,
                strategy_execution_model_hash, submission_window_ms,
                warmup_after_open_ms, submission_cutoff_before_close_ms,
                window_schema_version, execution_calendar_schema_version,
                execution_calendar_source, execution_calendar_hash, execution_session_date,
                submission_open_at, execution_open_at, execution_close_at, submission_cutoff_at,
                state, snapshot_id, decision_hash, state_version, created_at, updated_at
              ) VALUES (
                ${cycleId}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4', 'jev',
                ${qualificationRunId}, ${strategyProtocolHash}, ${accountId}, 1,
                'bayn.autonomous-cycle-execution-policy.v3', ${v8PolicyHash},
                ${executionModelHash}, 23100000,
                0, 300000,
                'bayn.autonomous-cycle-window.v3', 'bayn.alpaca-market-calendar-observation.v2',
                'alpaca-v2-calendar', ${calendarHash}, '2026-12-29',
                '2026-12-29T14:30:00.000Z'::timestamptz, '2026-12-29T14:30:00.000Z'::timestamptz,
                '2026-12-29T21:00:00.000Z'::timestamptz, '2026-12-29T20:55:00.000Z'::timestamptz,
                'ACTIVE', ${snapshotId}, ${cycleDecisionHash}, 1,
                ${observedAt}::timestamptz, ${observedAt}::timestamptz
              )
            `
            yield* sql`
              INSERT INTO public.intents (
                intent_id, schema_version, risk_decision_id, strategy_name, account_id, client_order_id,
                symbol, side, order_type, time_in_force, quantity_atoms, notional_limit_micros,
                limit_price_micros, state, state_version, created_at, updated_at,
                cycle_id, authority_generation_hash, decision_hash, policy_hash
              ) VALUES (
                ${intentId}, 'bayn.execution-intent.v5', ${riskDecisionId}, 'jev', ${accountId}, 'v62-pg-intent',
                'MU', 'BUY', 'LIMIT', 'DAY', 1000000000, 100000000,
                100000000, 'IO_STARTED', 1, ${observedAt}::timestamptz, ${observedAt}::timestamptz,
                ${cycleId}, ${authorityGenerationHash}, ${strategyDecisionHash}, ${v8PolicyHash}
              )
            `

            const seedDecision = (source: EvidenceSource, doc: TestDecisionDocument) =>
              Effect.gen(function* () {
                yield* sql`DELETE FROM public.execution_shadow_decision_metadata WHERE cycle_id = ${cycleId}`
                yield* sql`DELETE FROM public.autonomous_cycle_shadow_decisions WHERE cycle_id = ${cycleId}`
                if (source === 'metadata') {
                  // Only populate execution_shadow_decision_metadata (no raw shadow decision row)
                  // to prove readback succeeds solely from the metadata projection table.
                  yield* sql`
                    SELECT public.insert_execution_shadow_decision_metadata(
                      ${cycleId},
                      ${cycleDecisionHash},
                      ${doc.schemaVersion},
                      ${observedAt}::timestamptz,
                      ${sql.json(doc)}::jsonb
                    )
                  `
                } else {
                  // Only populate autonomous_cycle_shadow_decisions (no metadata row)
                  // to prove the raw-document fallback branch executes and matches.
                  yield* sql`
                    INSERT INTO public.autonomous_cycle_shadow_decisions (
                      cycle_id, schema_version, document, created_at
                    ) VALUES (
                      ${cycleId}, ${doc.schemaVersion}, ${sql.json(doc)}::jsonb, ${observedAt}::timestamptz
                    )
                  `
                }
              })

            captured = yield* fn(sql, seedDecision)
            return yield* Effect.fail(new RollbackTestTransaction())
          }),
        )
        .pipe(Effect.exit)
      if (Exit.isFailure(txExit)) {
        const squashed = Cause.squash(txExit.cause)
        if (!(squashed instanceof RollbackTestTransaction)) {
          return yield* Effect.fail(squashed as E)
        }
      }
      return captured
    }),
  )

describePostgres('v62 committed-entry readback across both persisted PostgreSQL evidence sources', () => {
  let runtime: TestRuntime

  beforeAll(async () => {
    if (baynTestPostgresUrl === undefined) throw new Error('Missing disposable PostgreSQL endpoint')
    const url = new URL(baynTestPostgresUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test'))
      throw new Error('Committed-entry readback tests require an isolated local _test database')
    runtime = ManagedRuntime.make(
      Layer.mergeAll(PgClient.layer({ url: Redacted.make(url.toString()), maxConnections: 1 }), NodeServices.layer),
    )
    await runtime.runPromise(resetAndMigratePostgresSchema)
  })

  afterAll(async () => {
    await runtime?.dispose()
  })

  test('v62 equity policy hash is distinct from v61 and remains unregistered', () => {
    expect(v62EquityPolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(v62EquityPolicyHash).not.toBe(v61EquityPolicyHash)
    expect(v62EquityPolicyHash).not.toBe(v60OrderFlowEquityPolicyHash)
    expect(isRegisteredJevProtocolVersion('bayn.jev.protocol.v62')).toBe(false)
    expect(isRegisteredJevProtocolVersion('bayn.jev.protocol.v61')).toBe(true)
  })

  for (const source of evidenceSources) {
    test(`reads v62 opening shorts and triple-risk longs from ${source} and drives authorizeFinalBrokerSubmit`, async () => {
      await withRolledBackBase(runtime, (sql, seedDecision) =>
        Effect.gen(function* () {
          const authority = makeV62Authority()
          const longIntent = makeLongIntent()
          const shortIntent = makeShortIntent()
          const readCtx = () => readFinalExecutionRiskContext(sql, accountId, observedAt, undefined, intentId)

          // Verify the intended branch is actually isolated (no pg_temp shadow, opposite table empty).
          const [tempCheck] = yield* sql<{ readonly temp_shadow: string | null }>`
            SELECT to_regclass('pg_temp.autonomous_cycle_shadow_decisions')::text AS temp_shadow
          `
          expect(tempCheck?.temp_shadow).toBeNull()

          // 1) v62 3x opening short with observedRanking=false and true both return reference bid & triple-risk.
          for (const observedRanking of [false, true]) {
            const flags = formatRecordedEntryFeatureFlags(
              resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true, xenonObservedRanking: observedRanking }),
            )
            yield* seedDecision(source, makeDocument({ featureFlags: flags, referencePriceMicros: '100000000' }))
            const [counts] = yield* sql<{ readonly meta_count: string; readonly raw_count: string }>`
              SELECT
                (SELECT count(*)::text FROM public.execution_shadow_decision_metadata WHERE cycle_id = ${cycleId}) AS meta_count,
                (SELECT count(*)::text FROM public.autonomous_cycle_shadow_decisions WHERE cycle_id = ${cycleId}) AS raw_count
            `
            expect(counts).toEqual(
              source === 'metadata' ? { meta_count: '1', raw_count: '0' } : { meta_count: '0', raw_count: '1' },
            )
            expect(yield* readCtx(), `${source} short 3x ranking=${observedRanking}`).toEqual({
              dayStartEquityMicros: '100000000000',
              peakEquityMicros: '100000000000',
              dailyTradedNotionalMicros: '0',
              sessionDrawdown: { highWaterEquityMicros: '100000000000', priorDenial: false, maxDrawdownBpsFloor: 0 },
              committedXenonTripleRisk: true,
              committedEntryReferencePriceMicros: '100000000',
            })
            let posts = 0
            const submitExit = yield* authorizeFinalBrokerSubmit(
              authority,
              shortIntent,
              Effect.sync(() => {
                posts += 1
              }),
              makeDeps(sql, { intent: shortIntent }),
              undefined,
              undefined,
              regularEquityCloseAt,
            ).pipe(Effect.exit)
            expect(Exit.isSuccess(submitExit), `${source} short 3x ranking=${observedRanking}`).toBe(true)
            expect(posts).toBe(1)
          }

          // 2) v62 1x opening short (featureFlags omitted) still reads reference bid, fails open-risk cap (NOT EntryProtectionUnverified) at 380bp+,
          //    and succeeds when held + proposed risk fits within the 375bp baseline cap.
          yield* seedDecision(source, makeDocument({ featureFlags: undefined, referencePriceMicros: '100000000' }))
          expect(yield* readCtx(), `${source} short 1x`).toMatchObject({
            committedXenonTripleRisk: false,
            committedEntryReferencePriceMicros: '100000000',
          })
          let short1xOverCapPosts = 0
          const short1xOverCapExit = yield* authorizeFinalBrokerSubmit(
            authority,
            shortIntent,
            Effect.sync(() => {
              short1xOverCapPosts += 1
            }),
            makeDeps(sql, { intent: shortIntent }),
            undefined,
            undefined,
            regularEquityCloseAt,
          ).pipe(Effect.exit)
          expect(Exit.isFailure(short1xOverCapExit), `${source} short 1x over cap`).toBe(true)
          if (Exit.isFailure(short1xOverCapExit)) {
            expect(Cause.squash(short1xOverCapExit.cause)).toMatchObject({
              _tag: 'ProjectedEntryRiskExceeded',
              budget: 'open',
            })
          }
          expect(short1xOverCapPosts).toBe(0)

          let short1xInCapPosts = 0
          const short1xInCapExit = yield* authorizeFinalBrokerSubmit(
            authority,
            shortIntent,
            Effect.sync(() => {
              short1xInCapPosts += 1
            }),
            makeDeps(sql, {
              intent: shortIntent,
              heldStopPriceMicros: '99100000',
              heldStopLimitMicros: '99000000', // $760 held risk (~76bp), fits comfortably in 375bp baseline
            }),
            undefined,
            undefined,
            regularEquityCloseAt,
          ).pipe(Effect.exit)
          expect(Exit.isSuccess(short1xInCapExit), `${source} short 1x within baseline cap`).toBe(true)
          expect(short1xInCapPosts).toBe(1)

          // 3) v62 triple-risk long at >375bp baseline & >400bp v61 cap succeeds at 3x; 1x rejects with ProjectedEntryRiskExceeded.
          yield* seedDecision(source, makeDocument())
          let long3xPosts = 0
          const long3xExit = yield* authorizeFinalBrokerSubmit(
            authority,
            longIntent,
            Effect.sync(() => {
              long3xPosts += 1
            }),
            makeDeps(sql, { intent: longIntent }),
          ).pipe(Effect.exit)
          expect(Exit.isSuccess(long3xExit), `${source} long 3x`).toBe(true)
          expect(long3xPosts).toBe(1)

          yield* seedDecision(
            source,
            makeDocument({
              featureFlags: formatRecordedEntryFeatureFlags(
                resolveBaynFeatureFlagsOverride({ xenonTripleRisk: false }),
              ),
            }),
          )
          let long1xPosts = 0
          const long1xExit = yield* authorizeFinalBrokerSubmit(
            authority,
            longIntent,
            Effect.sync(() => {
              long1xPosts += 1
            }),
            makeDeps(sql, { intent: longIntent }),
          ).pipe(Effect.exit)
          expect(Exit.isFailure(long1xExit), `${source} long 1x`).toBe(true)
          if (Exit.isFailure(long1xExit)) {
            expect(Cause.squash(long1xExit.cause)).toMatchObject({
              _tag: 'ProjectedEntryRiskExceeded',
              budget: 'open',
            })
          }
          expect(long1xPosts).toBe(0)

          // 4) F1_MEGA_HEDGE held directional symbols extract from both sources and omit when empty or non-hedge tag.
          yield* sql`UPDATE public.intents SET symbol = 'AAPL' WHERE intent_id = ${intentId}`
          yield* seedDecision(
            source,
            makeDocument({
              exitPolicy: { plans: { AAPL: { levels: { source: { tag: 'F1_MEGA_HEDGE' } } } } },
              xenonFilledSymbols: ['NVDA', 'AMD'],
            }),
          )
          expect((yield* readCtx()).committedF1HedgeHeldDirSymbols, `${source} F1_MEGA_HEDGE`).toEqual(['NVDA', 'AMD'])

          yield* seedDecision(
            source,
            makeDocument({
              exitPolicy: { plans: { AAPL: { levels: { source: { tag: 'F1_MEGA_HEDGE' } } } } },
              xenonFilledSymbols: [],
            }),
          )
          expect((yield* readCtx()).committedF1HedgeHeldDirSymbols, `${source} empty symbols`).toBeUndefined()

          yield* seedDecision(
            source,
            makeDocument({
              exitPolicy: { plans: { AAPL: { levels: { source: { tag: 'F1_DIR_SEMI' } } } } },
              xenonFilledSymbols: ['NVDA'],
            }),
          )
          expect((yield* readCtx()).committedF1HedgeHeldDirSymbols, `${source} non-hedge tag`).toBeUndefined()
          yield* sql`UPDATE public.intents SET symbol = 'MU' WHERE intent_id = ${intentId}`

          // 5) Preserved signed v61 readback continues to succeed on both sources.
          yield* seedDecision(
            source,
            makeDocument({ schemaVersion: 'bayn.jev.protocol.v61', equityPolicyHash: v61EquityPolicyHash }),
          )
          expect(yield* readCtx(), `${source} v61 preserved`).toMatchObject({
            committedXenonTripleRisk: true,
            committedEntryReferencePriceMicros: '100000000',
          })
        }),
      )
    })

    test(`fails closed on negative and cross-paired protocol fixtures from ${source}`, async () => {
      await withRolledBackBase(runtime, (sql, seedDecision) =>
        Effect.gen(function* () {
          const authority = makeV62Authority()
          const longIntent = makeLongIntent()
          const shortIntent = makeShortIntent()
          const readCtx = () => readFinalExecutionRiskContext(sql, accountId, observedAt, undefined, intentId)

          const negativeCases: readonly [string, () => TestDecisionDocument][] = [
            [
              'v62 cross-paired with v61EquityPolicyHash',
              () => makeDocument({ equityPolicyHash: v61EquityPolicyHash }),
            ],
            [
              'v62 cross-paired with v60OrderFlowEquityPolicyHash',
              () => makeDocument({ equityPolicyHash: v60OrderFlowEquityPolicyHash }),
            ],
            ['v62 with forged equityPolicyHash', () => makeDocument({ equityPolicyHash: 'e'.repeat(64) })],
            [
              'v61 cross-paired with v62EquityPolicyHash',
              () => makeDocument({ schemaVersion: 'bayn.jev.protocol.v61', equityPolicyHash: v62EquityPolicyHash }),
            ],
            [
              'v60 cross-paired with v62EquityPolicyHash',
              () => makeDocument({ schemaVersion: 'bayn.jev.protocol.v60', equityPolicyHash: v62EquityPolicyHash }),
            ],
            [
              'v62 with riskPolicy v7',
              () => {
                const doc = makeDocument()
                doc.riskPolicy = { schemaVersion: 'bayn.execution-risk-policy.v7' }
                return doc
              },
            ],
            [
              'v62 with dispatchable false',
              () => {
                const doc = makeDocument()
                doc.dispatchable = false
                doc.riskBlock = { reasonCodes: ['TURNOVER_EXCEEDED'] }
                return doc
              },
            ],
            [
              'v62 with mode OBSERVE',
              () => {
                const doc = makeDocument()
                doc.schemaVersion = 'bayn.observe-shadow-decision.v2'
                doc.mode = 'OBSERVE'
                doc.dispatchable = false
                return doc
              },
            ],
            [
              'v62 with blocked delta outcome',
              () => {
                const doc = makeDocument()
                doc.deltaRisk[0]!.evaluation.decision.outcome = RiskOutcome.Blocked
                return doc
              },
            ],
            [
              'v62 with swapped deltaRisk order',
              () => {
                const doc = makeDocument()
                doc.orderedIntentIds.unshift(siblingIntentId)
                doc.deltaRisk.unshift({
                  evaluation: { decision: { intentId: siblingIntentId, outcome: RiskOutcome.Approved } },
                  facts: { state: { referencePriceMicros: '50000000' } },
                })
                doc.deltaRisk.reverse()
                return doc
              },
            ],
          ]

          for (const [label, build] of negativeCases) {
            yield* seedDecision(source, build())
            const ctx = yield* readCtx()
            expect(ctx.committedXenonTripleRisk, `${source}: ${label}`).toBe(false)
            expect(ctx.committedEntryReferencePriceMicros, `${source}: ${label}`).toBeUndefined()
          }

          // Flag-only rejections preserve valid 1x reference bid readback while denying triple-risk scale.
          const flagNegativeCases: readonly [string, () => TestDecisionDocument][] = [
            [
              'v62 with retired v2 featureFlags snapshot',
              () =>
                makeDocument({
                  featureFlags: {
                    ...defaultBaynFeatureFlags,
                    schemaVersion: 'bayn.jev-entry-feature-flags.v2',
                    xenonTripleRisk: true,
                    xenonObservedRanking: false,
                  },
                }),
            ],
            [
              'v62 with wrong v3 schema flag string',
              () =>
                makeDocument({
                  featureFlags: {
                    schemaVersion: entryFeatureFlagsVersion,
                    xenonTripleRisk: 'true',
                    xenonObservedRanking: false,
                  },
                }),
            ],
          ]

          for (const [label, build] of flagNegativeCases) {
            yield* seedDecision(source, build())
            const ctx = yield* readCtx()
            expect(ctx.committedXenonTripleRisk, `${source}: ${label}`).toBe(false)
            expect(ctx.committedEntryReferencePriceMicros, `${source}: ${label}`).toBe('100000000')
          }

          // Prove fail-closed behavior propagates into authorizeFinalBrokerSubmit for cross-paired v62/v61 hash.
          yield* seedDecision(source, makeDocument({ equityPolicyHash: v61EquityPolicyHash }))
          let posts = 0
          const shortFail = yield* authorizeFinalBrokerSubmit(
            authority,
            shortIntent,
            Effect.sync(() => {
              posts += 1
            }),
            makeDeps(sql, { intent: shortIntent }),
            undefined,
            undefined,
            regularEquityCloseAt,
          ).pipe(Effect.exit)
          expect(Exit.isFailure(shortFail), `${source} cross-paired short`).toBe(true)
          if (Exit.isFailure(shortFail)) {
            expect(Cause.squash(shortFail.cause)).toMatchObject({ _tag: 'EntryProtectionUnverified' })
          }
          expect(posts).toBe(0)

          const longFail = yield* authorizeFinalBrokerSubmit(
            authority,
            longIntent,
            Effect.sync(() => {
              posts += 1
            }),
            makeDeps(sql, { intent: longIntent }),
          ).pipe(Effect.exit)
          expect(Exit.isFailure(longFail), `${source} cross-paired long`).toBe(true)
          if (Exit.isFailure(longFail)) {
            expect(Cause.squash(longFail.cause)).toMatchObject({
              _tag: 'ProjectedEntryRiskExceeded',
              budget: 'open',
            })
          }
          expect(posts).toBe(0)
        }),
      )
    })
  }

  test('preserves v61 session halt latch semantics (DAILY_LOSS_EXCEEDED does not latch; SESSION_DRAWDOWN_HALTED latches)', async () => {
    await withRolledBackBase(runtime, (sql, seedDecision) =>
      Effect.gen(function* () {
        yield* seedDecision('metadata', makeDocument())
        yield* sql`
          INSERT INTO public.mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence,
            operation, event_type, request_hash, consistency_delay_ms,
            occurred_at, denial_reason
          ) VALUES (
            ${'1'.repeat(64)}, 'bayn.paper-mutation-event.v1', ${'2'.repeat(64)}, ${intentId}, 1,
            'SUBMIT', 'SUBMIT_DENIED', ${'3'.repeat(64)}, 1000,
            '2026-12-29T16:00:00.000Z'::timestamptz, 'DAILY_LOSS_EXCEEDED'
          )
        `
        const afterDailyLoss = yield* readFinalExecutionRiskContext(sql, accountId, observedAt, undefined, intentId)
        expect(afterDailyLoss.sessionDrawdown?.priorDenial).toBe(false)

        yield* sql`
          INSERT INTO public.mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence,
            operation, event_type, request_hash, consistency_delay_ms,
            occurred_at, denial_reason
          ) VALUES (
            ${'4'.repeat(64)}, 'bayn.paper-mutation-event.v1', ${'5'.repeat(64)}, ${intentId}, 2,
            'SUBMIT', 'SUBMIT_DENIED', ${'6'.repeat(64)}, 1000,
            '2026-12-29T16:05:00.000Z'::timestamptz, 'SESSION_DRAWDOWN_HALTED'
          )
        `
        const afterSessionHalt = yield* readFinalExecutionRiskContext(sql, accountId, observedAt, undefined, intentId)
        expect(afterSessionHalt.sessionDrawdown?.priorDenial).toBe(true)

        let posts = 0
        const halted = yield* authorizeFinalBrokerSubmit(
          makeV62Authority(),
          makeLongIntent(),
          Effect.sync(() => {
            posts += 1
          }),
          makeDeps(sql, { intent: makeLongIntent() }),
        ).pipe(Effect.exit)
        expect(posts).toBe(0)
        expect(Exit.isFailure(halted)).toBe(true)
        if (Exit.isFailure(halted)) {
          expect(Cause.squash(halted.cause)).toMatchObject({ _tag: 'SessionDrawdownHalted' })
        }
      }),
    )
  })
})
