import { atTestTime } from '../effect-test-support'
import {
  cycleStoreFixture,
  noProtection,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { CandidateObservationStore } from './candidate-observation'
import { expect, test } from 'bun:test'
import { Clock, Effect, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'
import type { AutonomousCyclePassObservation } from '../runtime-state'
import { fixtureProtocol, fixtureRuntime } from '../testing/runtime-fixtures'
import { JevBatchStore } from '../jev/batch-evaluation'
import { buildObserveCycleDecision, decisionBuildError, buildMutationShadowCycleDecision } from './decision-builder'
import { makeExecutionRiskPolicy, strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { nativeJevBatchResult } from '../jev/native.test-support'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { runRecoveryFirstCyclePass } from './execution-cycle'
import { protectedAccountAdmission } from './account-admission'
import { BrokerRead } from '../broker/alpaca/model'
import { BrokerEnvironment } from '../broker/identity'
import { CycleState, CycleTerminalReason } from '../cycle/model'
import { CycleStore, CycleStoreError, type CycleStoreShape } from '../cycle/store/model'
import {
  BrokerEventStore,
  AuthorityGenerationStore,
  AuthorityRestrictionStore,
  FillAccountingStore,
  ReconciliationStore,
  ValuationStore,
  type AuthorityGenerationStoreShape,
  type ReconciliationStoreShape,
} from '../db/execution-store/contract'
import type { ExecutionProgram } from '../execution/runtime-program'
import { WriterFence } from '../execution/writer-fence'
import { unusedEntryExpiresAt } from '../cycle/entry-admission'
import {
  Authority,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TimeInForce,
  type Order,
  type Position,
} from '../execution/contracts'
import type { ReconciliationPassResult } from '../reconciler'
import { utcInstantFromEpochMillis } from '../time'
import {
  executionDate,
  accountId,
  generationHash,
  evaluatedAt,
  unusedAuthorityStore,
  withExecutionStores,
  provideJevTestServices,
  currentIntradayRuntime,
  cycle,
  account,
  heldPosition,
  reconciliationResult,
  calendarRead,
  decisionBrokerRead,
  provideDecisionServices,
  makeExactReconciliationServices,
  executionLifecycleFixture,
  fixtureRecoveryDriver,
  reconciliationResultAt,
  withAdmissionDrawdown,
  withAdmissionTurnover,
} from './observe-composition-harness.test-support'

test('entry expiry during reconciliation remains a non-dispatchable lifecycle result', async () => {
  const fixture = await executionLifecycleFixture()
  const cutoff = cycle.window.submissionCutoffAt
  let snapshots = 0
  const result = await Effect.runPromise(
    atTestTime(Date.parse(cutoff) - 1, () =>
      Effect.result(
        buildMutationShadowCycleDecision({
          authorityGenerationHash: generationHash,
          cycle,
          executionModel: fixture.preparation.executionModel,
          policy: fixture.policy,
          strategy: fixtureRuntime,
          reconcile: TestClock.setTime(Date.parse(cutoff)).pipe(Effect.as(reconciliationResultAt(cutoff))),
          intradayMarketData: {
            ...fixture.input.intradayMarketData,
            loadSnapshot: () =>
              Effect.sync(() => {
                snapshots += 1
              }).pipe(Effect.andThen(Effect.die('An expired entry must not read strategy inputs'))),
          },
        }).pipe(Effect.mapError(decisionBuildError)),
      ),
    ).pipe((program) => provideDecisionServices(program, calendarRead([])), Effect.provide(TestClock.layer())),
  )
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result))
    expect(result.failure).toMatchObject({
      failure: 'not-ready',
      readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
    })
  expect(snapshots).toBe(0)
})

test.each([
  { field: 'peakEquityMicros', limit: 'maxDrawdownMicros', reason: 'DRAWDOWN_EXCEEDED', excess: 1n },
  { field: 'dayStartEquityMicros', limit: 'maxDailyLossMicros', reason: 'DAILY_LOSS_EXCEEDED', excess: 1n },
  { field: 'peakEquityMicros', limit: 'maxDrawdownMicros', reason: 'DRAWDOWN_EXCEEDED', excess: 0n },
  { field: 'dayStartEquityMicros', limit: 'maxDailyLossMicros', reason: 'DAILY_LOSS_EXCEEDED', excess: 0n },
] as const)('$reason entry protection retains the exact limit with $excess excess micros', async (entry) => {
  const fixture = await executionLifecycleFixture()
  const original = reconciliationResult(generationHash, Authority.Execution)
  const boundary =
    BigInt(original.brokerState.account.equityMicros) + BigInt(fixture.policy[entry.limit]) + entry.excess
  const facts = {
    ...original,
    riskContext: {
      ...original.riskContext,
      dayStartEquityMicros:
        entry.field === 'dayStartEquityMicros' ? boundary.toString() : original.riskContext.dayStartEquityMicros,
      peakEquityMicros: boundary.toString(),
    },
  }
  let snapshots = 0
  let batches = 0
  let calendarReads = 0
  const result = await Effect.runPromise(
    atTestTime(Date.parse(evaluatedAt), () =>
      Effect.result(
        buildMutationShadowCycleDecision({
          authorityGenerationHash: generationHash,
          cycle,
          executionModel: fixture.preparation.executionModel,
          policy: fixture.policy,
          strategy: fixtureRuntime,
          reconcile: Effect.succeed(facts),
          intradayMarketData: {
            ...fixture.input.intradayMarketData,
            loadSnapshot: (query) => {
              snapshots++
              return fixture.input.intradayMarketData.loadSnapshot(query)
            },
          },
        }).pipe(
          Effect.mapError(decisionBuildError),
          Effect.provideService(JevBatchStore, {
            read: () => Effect.die('Unexpected batch read'),
            pending: () => Effect.succeed([]),
            begin: ({ plan }) =>
              Clock.currentTimeMillis.pipe(
                Effect.map((now) => {
                  batches++
                  return {
                    plan,
                    dispatches: [],
                    result: nativeJevBatchResult(plan, utcInstantFromEpochMillis(now), () => true),
                  }
                }),
              ),
            complete: () => Effect.die('Unexpected batch finish'),
            finish: () => Effect.die('Unexpected batch finish'),
          }),
        ),
      ),
    ).pipe(
      (program) =>
        provideDecisionServices(program, (query) => {
          calendarReads++
          return entry.excess > 0n
            ? Effect.die('A protected entry must not request the calendar')
            : calendarRead([])(query)
        }),
      Effect.provide(TestClock.layer()),
    ),
  )
  if (entry.excess > 0n) {
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toMatchObject({
        failure: 'not-ready',
        readiness: {
          reason: DecisionReadinessReason.AccountProtection,
          message: expect.stringContaining(entry.reason),
        },
      })
      expect(result.failure).not.toHaveProperty('readiness.accountProtectionReasons')
    }
    expect(snapshots).toBe(0)
    expect(batches).toBe(0)
    expect(calendarReads).toBe(0)
  } else {
    expect(Result.isSuccess(result)).toBe(true)
    if (Result.isSuccess(result)) expect(result.success.riskBlock).toBeUndefined()
    expect(snapshots).toBeGreaterThan(0)
    expect(batches).toBeGreaterThan(0)
    expect(calendarReads).toBeGreaterThan(0)
  }
})

test.each([0n, 1n])('exhausted turnover blocks entry inference at %s excess micros', async (excess) => {
  const fixture = await executionLifecycleFixture()
  const original = reconciliationResult(generationHash, Authority.Execution)
  if (fixture.policy.maxDailyTradedNotionalMicros === null) throw new Error('Expected bounded fixture policy')
  const facts = {
    ...original,
    riskContext: {
      ...original.riskContext,
      dailyTradedNotionalMicros: (BigInt(fixture.policy.maxDailyTradedNotionalMicros) + excess).toString(),
    },
  }
  const result = await Effect.runPromise(
    atTestTime(Date.parse(evaluatedAt), () =>
      Effect.result(
        buildMutationShadowCycleDecision({
          authorityGenerationHash: generationHash,
          cycle,
          executionModel: fixture.preparation.executionModel,
          policy: fixture.policy,
          strategy: fixtureRuntime,
          reconcile: Effect.succeed(facts),
          intradayMarketData: {
            ...fixture.input.intradayMarketData,
            loadSnapshot: () => Effect.die('Exhausted turnover must not load candidate data or start inference'),
          },
        }).pipe(Effect.mapError(decisionBuildError)),
      ),
    ).pipe(
      (program) => provideDecisionServices(program, () => Effect.die('Exhausted turnover must not read the calendar')),
      Effect.provide(TestClock.layer()),
    ),
  )
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result))
    expect(result.failure).toMatchObject({
      failure: 'not-ready',
      readiness: { reason: DecisionReadinessReason.TurnoverBudgetExhausted },
    })
})

test('uncapped paper policy admits entry inference above the former million-dollar cap', async () => {
  const fixture = await executionLifecycleFixture()
  const policy = Result.getOrThrow(
    makeExecutionRiskPolicy(accountId, fixtureProtocol.universe, BrokerEnvironment.Sandbox),
  )
  const original = reconciliationResult(generationHash, Authority.Execution)
  let snapshots = 0
  const result = await Effect.runPromise(
    atTestTime(Date.parse(evaluatedAt), () =>
      Effect.result(
        buildMutationShadowCycleDecision({
          authorityGenerationHash: generationHash,
          cycle,
          executionModel: fixture.preparation.executionModel,
          policy,
          strategy: fixtureRuntime,
          reconcile: Effect.succeed({
            ...original,
            riskContext: { ...original.riskContext, dailyTradedNotionalMicros: '1018000000000' },
          }),
          intradayMarketData: {
            ...fixture.input.intradayMarketData,
            loadSnapshot: (query) => {
              snapshots++
              return fixture.input.intradayMarketData.loadSnapshot(query)
            },
          },
        }),
      ),
    ).pipe((program) => provideDecisionServices(program, calendarRead([])), Effect.provide(TestClock.layer())),
  )
  expect(Result.isSuccess(result)).toBe(true)
  expect(snapshots).toBeGreaterThan(0)
  const facts = {
    ...reconciliationResultAt(evaluatedAt),
    riskContext: { ...original.riskContext, dailyTradedNotionalMicros: '1018000000000' },
  }
  expect(protectedAccountAdmission(facts, policy, generationHash, evaluatedAt)).toBeUndefined()
  expect(
    protectedAccountAdmission(withAdmissionDrawdown(facts, policy), policy, generationHash, evaluatedAt)?.readiness
      .reason,
  ).toBe(DecisionReadinessReason.AccountProtection)
})

test('account drawdown and exhausted turnover do not suppress read-only strategy observations', async () => {
  const fixture = await executionLifecycleFixture()
  const original = reconciliationResult(generationHash, Authority.Observe)
  const policy = await Effect.runPromise(
    Effect.fromResult(makeExecutionRiskPolicy(accountId, fixtureProtocol.universe)),
  )
  if (policy.maxDailyTradedNotionalMicros === null) throw new Error('Expected bounded fixture policy')
  const maximumTurnover = policy.maxDailyTradedNotionalMicros
  let snapshots = 0
  const result = await Effect.runPromise(
    atTestTime(Date.parse(evaluatedAt), () =>
      Effect.result(
        buildObserveCycleDecision({
          authorityGenerationHash: generationHash,
          cycle,
          executionModel: fixture.preparation.executionModel,
          policy,
          strategy: fixtureRuntime,
          reconcile: Effect.succeed({
            ...original,
            riskContext: {
              ...original.riskContext,
              peakEquityMicros: (
                BigInt(original.brokerState.account.equityMicros) +
                BigInt(policy.maxDrawdownMicros) +
                1n
              ).toString(),
              dailyTradedNotionalMicros: maximumTurnover,
            },
          }),
          intradayMarketData: {
            ...fixture.input.intradayMarketData,
            loadSnapshot: (query) => {
              snapshots++
              return fixture.input.intradayMarketData.loadSnapshot(query)
            },
          },
        }),
      ),
    ).pipe((program) => provideDecisionServices(program, calendarRead([])), Effect.provide(TestClock.layer())),
  )
  expect(Result.isSuccess(result)).toBe(true)
  expect(snapshots).toBeGreaterThan(0)
})

test('flat turnover admission blocks at the exact cap and resumes from fresh capacity', async () => {
  const policy = await Effect.runPromise(
    Effect.fromResult(strategyExecutionRiskPolicy(accountId, currentIntradayRuntime)),
  )
  const original = reconciliationResultAt(evaluatedAt)
  if (policy.maxDailyTradedNotionalMicros === null) throw new Error('Expected bounded fixture policy')
  for (const excess of [-1n, 0n, 1n]) {
    const facts = {
      ...original,
      riskContext: {
        ...original.riskContext,
        dailyTradedNotionalMicros: (BigInt(policy.maxDailyTradedNotionalMicros) + excess).toString(),
      },
    }
    const result = protectedAccountAdmission(facts, policy, generationHash, evaluatedAt)
    if (excess < 0n) expect(result).toBeUndefined()
    else
      expect(result).toMatchObject({
        outcome: 'ADMISSION_WAITING',
        readiness: { reason: DecisionReadinessReason.TurnoverBudgetExhausted },
        admissionProtection: {
          inputs: {
            schemaVersion: 'bayn.account-protection-inputs.v2',
            dailyTradedNotionalMicros: facts.riskContext.dailyTradedNotionalMicros,
          },
        },
      })
  }
  expect(protectedAccountAdmission(original, policy, generationHash, evaluatedAt)).toBeUndefined()
})

test('flat admission protection preserves exact limit boundaries and resumes from new preflight facts', async () => {
  const policy = await Effect.runPromise(
    Effect.fromResult(strategyExecutionRiskPolicy(accountId, currentIntradayRuntime)),
  )
  const original = reconciliationResultAt(evaluatedAt)
  const equity = BigInt(original.brokerState.account.equityMicros)
  for (const excess of [0n, 1n]) {
    for (const field of ['dayStartEquityMicros', 'peakEquityMicros'] as const) {
      const limit = field === 'dayStartEquityMicros' ? policy.maxDailyLossMicros : policy.maxDrawdownMicros
      const facts = {
        ...original,
        riskContext: { ...original.riskContext, [field]: (equity + BigInt(limit) + excess).toString() },
      }
      const result = protectedAccountAdmission(facts, policy, generationHash, evaluatedAt)
      if (excess === 0n) expect(result).toBeUndefined()
      else {
        expect(result).toMatchObject({
          outcome: 'ADMISSION_WAITING',
          readiness: {
            reason: DecisionReadinessReason.AccountProtection,
            message: expect.stringContaining(
              field === 'dayStartEquityMicros' ? 'DAILY_LOSS_EXCEEDED' : 'DRAWDOWN_EXCEEDED',
            ),
          },
          admissionProtection: {
            authorityGenerationHash: generationHash,
            reconciliationId: original.report.reconciliation.reconciliationId,
            tradingDate: executionDate,
            validUntil: utcInstantFromEpochMillis(Date.parse(evaluatedAt) + policy.maxBrokerStateAgeMs),
          },
        })
        expect(result).not.toHaveProperty('readiness.accountProtectionReasons')
      }
    }
  }
  expect(
    protectedAccountAdmission(withAdmissionDrawdown(original, policy), policy, generationHash, evaluatedAt),
  ).toBeDefined()
  expect(
    protectedAccountAdmission(reconciliationResultAt(evaluatedAt), policy, generationHash, evaluatedAt),
  ).toBeUndefined()
  const both = {
    ...withAdmissionDrawdown(original, policy),
    riskContext: {
      ...withAdmissionDrawdown(original, policy).riskContext,
      dayStartEquityMicros: (equity + BigInt(policy.maxDailyLossMicros) + 1n).toString(),
    },
  }
  expect(protectedAccountAdmission(both, policy, generationHash, evaluatedAt)?.readiness.message).toBe(
    'Existing account limits block new entries: DAILY_LOSS_EXCEEDED, DRAWDOWN_EXCEEDED',
  )
})

test('admission protection requires exact current flat, settled and generation-bound evidence', async () => {
  const policy = await Effect.runPromise(
    Effect.fromResult(strategyExecutionRiskPolicy(accountId, currentIntradayRuntime)),
  )
  const facts = withAdmissionDrawdown(reconciliationResultAt(evaluatedAt), policy)
  const authority = facts.riskContext.authority
  if (authority === null) throw new Error('fixture requires authority')
  const unavailable: readonly (ReconciliationPassResult | undefined)[] = [
    undefined,
    { ...facts, riskContext: { ...facts.riskContext, unknownMutationCount: 1 } },
    { ...facts, riskContext: { ...facts.riskContext, authority: null, authorityObservedAt: null } },
    { ...facts, riskContext: { ...facts.riskContext, authority: { ...authority, generationHash: 'f'.repeat(64) } } },
    {
      ...facts,
      riskContext: {
        ...facts.riskContext,
        authority: { ...authority, maximum: Authority.Observe, effective: Authority.Observe },
      },
    },
    {
      ...facts,
      riskContext: {
        ...facts.riskContext,
        authority: { ...authority, effective: Authority.Observe, kill: KillState.Active },
      },
    },
    {
      ...facts,
      riskContext: {
        ...facts.riskContext,
        authorityObservedAt: utcInstantFromEpochMillis(Date.parse(evaluatedAt) + 1),
      },
    },
    { ...facts, report: { ...facts.report, metrics: { ...facts.report.metrics, accountingExact: false } } },
    {
      ...facts,
      report: {
        ...facts.report,
        reconciliation: { ...facts.report.reconciliation, status: ReconciliationStatus.Discrepancy },
      },
    },
    { ...facts, brokerState: { ...facts.brokerState, unknownOrderCount: 1 } },
    {
      ...facts,
      brokerState: { ...facts.brokerState, account: { ...facts.brokerState.account, accountId: 'foreign-account' } },
    },
    {
      ...facts,
      brokerState: {
        ...facts.brokerState,
        reconciliation: { ...facts.brokerState.reconciliation, expectedHash: 'f'.repeat(64) },
      },
    },
  ]
  for (const candidate of unavailable)
    expect(protectedAccountAdmission(candidate, policy, generationHash, evaluatedAt)).toBeUndefined()
  expect(
    protectedAccountAdmission(
      facts,
      policy,
      generationHash,
      utcInstantFromEpochMillis(Date.parse(evaluatedAt) + policy.maxBrokerStateAgeMs),
    ),
  ).toBeUndefined()
  const positions: readonly Position[] = [heldPosition({ observedAt: evaluatedAt })]
  const order: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId,
    brokerOrderId: 'pending-admission-order',
    clientOrderId: 'pending-admission-client',
    symbol: 'NVDA',
    side: OrderSide.Buy,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: '1000000000',
    filledQuantityAtoms: '0',
    limitPriceMicros: '100000000',
    status: OrderStatus.New,
    observedAt: evaluatedAt,
  }
  for (const candidate of [
    reconciliationResultAt(evaluatedAt, 0, 0, positions),
    reconciliationResultAt(evaluatedAt, 0, 0, [], [order]),
  ])
    expect(
      protectedAccountAdmission(withAdmissionDrawdown(candidate, policy), policy, generationHash, evaluatedAt),
    ).toBeUndefined()
  const beforeMidnight = '2026-09-05T03:59:59.999Z'
  const priorDate = withAdmissionDrawdown(reconciliationResultAt(beforeMidnight), policy)
  expect(protectedAccountAdmission(priorDate, policy, generationHash, beforeMidnight)).toBeDefined()
  expect(protectedAccountAdmission(priorDate, policy, generationHash, '2026-09-05T04:00:00.000Z')).toBeUndefined()
})

test.each(
  (['empty', 'expired', 'bound'] as const).flatMap((kind) =>
    (['drawdown', 'turnover'] as const).map((protection) => ({ kind, protection })),
  ),
)(
  '$protection protected $kind account preserves recovery priority without new cycle writes',
  async ({ kind, protection }) => {
    const fixture = await executionLifecycleFixture()
    const services = makeExactReconciliationServices(Authority.Execution)
    const at = kind === 'expired' ? utcInstantFromEpochMillis(unusedEntryExpiresAt(cycle)) : evaluatedAt
    const calls: string[] = []
    const forbidden = () =>
      Effect.die('Protected admission must not acquire, activate, read strategy data or mutate the broker')
    const store: CycleStoreShape = cycleStoreFixture({
      readOldestUnfinished: () =>
        Effect.sync(() => {
          calls.push('unfinished')
          return kind === 'empty' ? Option.none() : Option.some(kind === 'bound' ? fixture.boundCycle : cycle)
        }),
      readDecisionDocument: () =>
        Effect.sync(() => {
          calls.push('bound-recovery')
        }).pipe(
          Effect.andThen(
            Effect.fail(
              new CycleStoreError({
                operation: 'read-decision-document',
                failure: 'query',
                message: 'bound recovery sentinel',
              }),
            ),
          ),
        ),
      block: (_id, reason, observedAt) =>
        Effect.sync(() => {
          calls.push('expire')
          expect(reason).toBe(CycleTerminalReason.UnusedEntryExpired)
          return {
            cycle: {
              ...cycle,
              state: CycleState.Blocked,
              terminalReason: reason,
              updatedAt: observedAt,
              terminalAt: observedAt,
            },
            changed: true,
          }
        }),
    })
    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const results = []
        for (let index = 0; index < (kind === 'empty' ? 3 : 1); index++) {
          const observedAt = utcInstantFromEpochMillis(Date.parse(at) + index * 35_000)
          yield* TestClock.setTime(Date.parse(observedAt))
          results.push(
            yield* Effect.result(
              runRecoveryFirstCyclePass(
                fixture.input,
                fixture.policy,
                {
                  cycleBindingId: cycle.identity.qualificationRunId,
                  accountId,
                  strategyName: 'jev',
                  strategyProtocolHash: fixture.preparation.strategyProtocolHash,
                  executionPolicy: fixture.preparation.executionPolicy,
                  nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
                  buildDecision: forbidden,
                  buildDecisionEvidence: forbidden,
                },
                { read: forbidden(), refresh: forbidden() },
                { _tag: 'Mutation', executionProgram: fixture.input.executionProgram },
                (protection === 'drawdown' ? withAdmissionDrawdown : withAdmissionTurnover)(
                  reconciliationResultAt(observedAt),
                  fixture.policy,
                ),
              ),
            ),
          )
        }
        return results
      }).pipe(
        Effect.provideService(CycleStore, store),
        Effect.provideService(BrokerRead, decisionBrokerRead(forbidden)),
        withFixtureIntentStore(noProtection),
        withFixtureMutationStore(),
        Effect.provideService(AuthorityGenerationStore, unusedAuthorityStore),
        Effect.provideService(AuthorityRestrictionStore, { restrictAuthority: forbidden }),
        Effect.provideService(BrokerEventStore, services.executionStore),
        Effect.provideService(FillAccountingStore, services.executionStore),
        Effect.provideService(ValuationStore, services.executionStore),
        Effect.provideService(ReconciliationStore, services.executionStore),
        Effect.provideService(WriterFence, services.writerFence),
        Effect.provideService(CandidateObservationStore, { record: forbidden, latestJevWindowEnd: forbidden }),
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
    if (kind === 'empty') {
      expect(calls).toEqual(['unfinished', 'unfinished', 'unfinished'])
      for (const result of results)
        expect(result).toMatchObject({ _tag: 'Success', success: { outcome: 'ADMISSION_WAITING' } })
    } else if (kind === 'expired') {
      expect(calls).toEqual(['unfinished', 'expire'])
      expect(results[0]).toMatchObject({ _tag: 'Success', success: { outcome: 'RECOVERED', action: 'BLOCKED' } })
    } else {
      expect(calls).toEqual(['unfinished', 'bound-recovery'])
      expect(results[0]).toMatchObject({ _tag: 'Failure', failure: { operation: 'recover-cycle' } })
    }
  },
)

test('cycle-free protection rechecks stream updates and retains its original financial freshness deadline', async () => {
  const fixture = await executionLifecycleFixture()
  const services = makeExactReconciliationServices(Authority.Execution)
  let reconciliationWrites = 0
  let reconciliationRecords = 0
  let unfinishedReads = 0
  let projectionChecks = 0
  const passes: AutonomousCyclePassObservation[] = []
  const forbidden = () => Effect.die('Protected driver must not acquire, activate, infer or mutate')
  const executionStore = {
    ...services.executionStore,
    readAuthorityState: forbidden(),
    reconcile: (accountId, snapshot) =>
      services.executionStore.reconcile(accountId, snapshot).pipe(
        Effect.map((result) => {
          reconciliationWrites += 1
          return {
            ...result,
            persisted: {
              ...result.persisted,
              riskContext: {
                ...result.persisted.riskContext,
                peakEquityMicros: (
                  BigInt(account.equityMicros) +
                  BigInt(fixture.policy.maxDrawdownMicros) +
                  1n
                ).toString(),
              },
            },
          }
        }),
      ),
  } satisfies ReconciliationStoreShape & AuthorityGenerationStoreShape
  const store: CycleStoreShape = cycleStoreFixture({
    readOldestUnfinished: () =>
      Effect.sync(() => {
        unfinishedReads += 1
        return Option.none()
      }),
  })
  const executionProgram: ExecutionProgram = {
    ...fixture.input.executionProgram,
    recordReconciliation: () =>
      Effect.sync(() => {
        reconciliationRecords += 1
      }),
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(evaluatedAt))
      const driver = yield* fixtureRecoveryDriver(fixture, forbidden, {
        input: {
          ...fixture.input,
          intradayMarketData: {
            check: Effect.sync(() => {
              projectionChecks += 1
            }),
            loadSnapshot: forbidden,
            verifyReference: forbidden,
          },
        },
        startup: {
          cycleBindingId: cycle.identity.qualificationRunId,
          recordPass: (pass) =>
            Effect.sync(() => {
              passes.push(pass)
            }),
        },
        capability: { _tag: 'Mutation', executionProgram },
      })
      expect(driver.nextDelayMs).toBe(30_000)
      for (let index = 0; index < 3; index++) {
        const result = yield* driver.advance
        expect(result.observation).toMatchObject({
          result: 'SUCCESS',
          outcome: 'ADMISSION_WAITING',
          readiness: { reason: DecisionReadinessReason.AccountProtection },
        })
        if (result.result?.outcome !== 'ADMISSION_WAITING')
          throw new Error('Expected account protection admission evidence')
        const validUntil = result.result.admissionProtection.validUntil
        expect(result.nextWakeAt).toBe(validUntil)
        expect(result.nextDelayMs).toBe(Date.parse(validUntil) - (yield* Clock.currentTimeMillis))
        expect([reconciliationWrites, reconciliationRecords, unfinishedReads, projectionChecks, passes.length]).toEqual(
          Array(5).fill(index + 1),
        )
        // A fresh canonical broker event can arrive before the retained protection deadline.
        yield* TestClock.adjust(30_000)
      }
    }).pipe(
      Effect.provideService(BrokerRead, services.brokerRead),
      Effect.provideService(CycleStore, store),
      withExecutionStores(executionStore),
      Effect.provideService(WriterFence, services.writerFence),
      withFixtureIntentStore(noProtection),
      withFixtureMutationStore(),
      Effect.provideService(CandidateObservationStore, { record: forbidden, latestJevWindowEnd: forbidden }),
      provideJevTestServices,
      Effect.provide(TestClock.layer()),
    ),
  )
})
