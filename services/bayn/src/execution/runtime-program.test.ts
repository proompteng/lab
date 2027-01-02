import { intentStoreFixture, mutationStoreFixture } from '../testing/execution-stores.test-support'
import { entryProviderFixture } from '../jev/entry-inference.test-support'
import { makeReplayInferenceBudget } from '../intraday-replay/inference-timing'
import { chartProviderFixture } from '../jev/entry-inference.test-support'
import { describe, expect, test } from 'bun:test'

import { Cause, Clock, Deferred, Effect, Exit, Fiber, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'

import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  AssetReadPurpose,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type Account,
  type BrokerReadShape,
  type Order,
  type Position,
  type ReadEvidence,
  type ReadResult,
} from '../broker/alpaca/model'
import type { VerifiedProtectionReleaseSchema } from './protection-release'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { BrokerMutationError, MutationOperation, invalidRequest } from '../broker/alpaca-mutations/model'
import { canonicalHashV1Result } from '../hash'
import { ReplayBrokerFailure } from '../intraday-replay/broker'
import { makeReplayInferenceTiming } from '../intraday-replay/inference-timing'
import { BrokerMode, type Policy } from '../risk'
import {
  BrokerAccess,
  CapitalAuthorityKind,
  grantedCapitalAuthority,
  makeExecutionAuthority,
  makeCapitalGrantRecord,
  noCapitalAuthority,
  type ExecutionStrategyIdentity,
} from './authority'
import {
  IntentState,
  OrderSide,
  OrderType,
  RiskOutcome,
  TimeInForce,
  type Intent,
  type RiskDecision,
} from './contracts'
import type { StoredIntent } from './intents/domain'
import { protectionCancelCommandScopeMatches } from './intents/postgres'
import {
  authorizeFinalBrokerSubmit as authorizeCachedFinalBrokerSubmit,
  makeExecutionProgram,
  type ExecutionProgramDependencies,
} from './runtime-program'
import {
  brokerAssetFixture,
  cachedBrokerStateFixture,
  nativeBrokerStateFixture,
  submissionProjectionFixture,
} from './broker-state-cache.fixture'
import { makeBrokerStateCache } from './broker-state-cache'
import { WriterFenceError } from './writer-fence'
import { MutationEventType, MutationStoreError, type MutationEvent } from './mutations/model'
import { mutationIdResult } from './mutations/decisions'

const authorizeFinalBrokerSubmit = <A, E, R>(
  authority: Parameters<typeof makeExecutionProgram>[0] & { brokerAccess: BrokerAccess.Mutation },
  intent: Intent,
  transmit: Effect.Effect<A, E, R>,
  deps: ExecutionProgramDependencies,
) =>
  authorizeCachedFinalBrokerSubmit(authority, intent, transmit, {
    ...deps,
    brokerRead: submissionProjectionFixture(deps.brokerRead),
    brokerStateCache: {
      ...deps.brokerStateCache,
      take: () =>
        Effect.all([deps.brokerRead.positions, deps.brokerRead.orders()]).pipe(
          Effect.orDie,
          Effect.map(([positions, orders]) => cachedBrokerStateFixture(brokerAccount(), positions.value, orders.value)),
        ),
    },
  })

const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const authorityGenerationHash = '1'.repeat(64)
const observedAt = '2026-07-28T08:00:00.000Z'
const strategy: ExecutionStrategyIdentity = {
  name: 'risk-balanced-trend',
  behaviorHash: '2'.repeat(64),
  parameterHash: '3'.repeat(64),
  parameterSchemaVersion: 'bayn.risk-balanced-trend.protocol.v4',
}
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
  maxOpenOrders: 1,
  decisionTtlMs: 300_000,
}
const riskPolicyHash = Result.getOrThrow(canonicalHashV1Result(riskPolicy))
const identity = (environment: BrokerEnvironment) =>
  Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment,
      accountId,
    }),
  )

const dependencies = (label: string): ExecutionProgramDependencies => ({
  brokerStateCache: {
    record: () => Effect.void,
    invalidate: Effect.void,
    take: () => Effect.succeed(cachedBrokerStateFixture(brokerAccount())),
  },
  verifyBrokerStateVersion: (_version, _intentId, requireCryptoEntryFeeBound) =>
    Effect.succeed(requireCryptoEntryFeeBound ? 25 : null),
  brokerRead: stableBrokerRead(),
  brokerMutation: {
    submit: () => Effect.die(new Error(`${label} submit must not run during composition proof`)),
    cancel: () => Effect.die(new Error(`${label} cancel must not run during composition proof`)),
  },
  intentStore: {} as ExecutionProgramDependencies['intentStore'],
  mutationStore: {} as ExecutionProgramDependencies['mutationStore'],
  writerFence: {} as ExecutionProgramDependencies['writerFence'],
  riskPolicy,
  readFinalExecutionRiskContext: () =>
    Effect.succeed({
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: '1000000000',
      peakEquityMicros: '1000000000',
    }),
  persistedCapitalGrants: {
    lockForSubmit: () =>
      Effect.die(new Error(`${label} persisted capital grant lock must not run during composition proof`)),
    read: () => Effect.die(new Error(`${label} persisted capital grant read must not run during composition proof`)),
  },
  currentUtcInstant: Effect.succeed(observedAt),
})

const readEvidence: ReadEvidence = {
  requestId: 'runtime-program-test',
  status: 200,
  contentHash: '4'.repeat(64),
  observedAt,
}
const readResult = <A>(value: A): ReadResult<A> => ({ value, evidence: readEvidence })
const brokerAccount = (overrides: Partial<Account> = {}): Account => ({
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
  buyingPowerMicros: '1000000000',
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  observedAt,
  ...overrides,
})
const brokerPosition = (overrides: Partial<Position> = {}): Position => ({
  accountId,
  assetId: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
  symbol: 'AMD',
  exchange: AssetExchange.Nasdaq,
  assetClass: AssetClass.UsEquity,
  side: PositionSide.Long,
  quantityAtoms: '1000000000',
  averageEntryPriceMicros: '100000000',
  costBasisMicros: '100000000',
  marketPriceMicros: '100000000',
  marketValueMicros: '100000000',
  unrealizedPnlMicros: '0',
  observedAt,
  ...overrides,
})

const stableBrokerRead = (positions: readonly Position[] = [], account: Account = brokerAccount()): BrokerReadShape => {
  const unusedRead = Effect.die(new Error('stable broker fixture used an unrelated broker read'))
  return submissionProjectionFixture({
    account: Effect.succeed(readResult(account)),
    accountConfiguration: unusedRead,
    assetBySymbol: (symbol) => Effect.succeed(readResult(brokerAssetFixture(symbol, observedAt))),
    positions: Effect.succeed(readResult(positions)),
    orders: () => Effect.succeed(readResult([])),
    orderById: () => unusedRead,
    orderByClientId: () => unusedRead,
    feeActivities: () => unusedRead,
    fillActivities: () => unusedRead,
    marketCalendar: () => unusedRead,
  })
}

const liveGrantFixture = (
  brokerIdentity: ReturnType<typeof identity>,
  limits: Partial<Parameters<typeof makeCapitalGrantRecord>[0]['limits']> = {},
) =>
  Result.getOrThrow(
    makeCapitalGrantRecord({
      schemaVersion: 'bayn.capital-grant.v2',
      brokerIdentity,
      authorityGenerationHash,
      strategy,
      validFrom: '2026-07-28T07:00:00.000Z',
      validUntil: '2026-07-28T09:00:00.000Z',
      issuedAt: '2026-07-28T06:00:00.000Z',
      issuedBy: 'operator:test',
      limits: {
        maxGrossNotionalMicros: '100000000000',
        maxOrderNotionalMicros: '10000000000',
        maxPositionNotionalMicros: '25000000000',
        maxDailyLossMicros: '1000000000',
        maxOpenOrders: 5,
        ...limits,
      },
    }),
  )

const mutationAuthorityFixture = (
  brokerIdentity: ReturnType<typeof identity>,
  capitalAuthority: Parameters<typeof makeExecutionAuthority>[0]['capitalAuthority'],
) => {
  const authority = Result.getOrThrow(
    makeExecutionAuthority({
      brokerIdentity,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority,
      strategy,
      observedAt,
    }),
  )
  if (authority.brokerAccess !== BrokerAccess.Mutation) throw new Error('fixture requires mutation authority')
  return authority
}

const approvedIntentFixture = (
  binding: Pick<Intent, 'intentId' | 'riskDecisionId' | 'cycleId' | 'decisionHash' | 'clientOrderId'>,
): Intent => ({
  schemaVersion: 'bayn.execution-intent.v5',
  authorityGenerationHash,
  strategyName: strategy.name,
  policyHash: riskPolicyHash,
  accountId,
  symbol: 'AMD',
  side: OrderSide.Buy,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.Day,
  quantityAtoms: '1000000000',
  notionalLimitMicros: '100000000',
  limitPriceMicros: '100000000',
  state: IntentState.IoStarted,
  createdAt: '2026-07-28T07:59:00.000Z',
  ...binding,
})

const approvalFixture = (
  intent: Intent,
  overrides: Pick<RiskDecision, 'decisionId' | 'inputHash'> & Partial<Pick<RiskDecision, 'expiresAt'>>,
): RiskDecision => ({
  schemaVersion: 'bayn.paper-risk-decision.v1',
  intentId: intent.intentId,
  policyHash: intent.policyHash,
  outcome: RiskOutcome.Approved,
  reasonCodes: [],
  decidedAt: '2026-07-28T07:59:00.001Z',
  expiresAt: '2026-07-28T08:30:00.000Z',
  ...overrides,
})

const finalLiveFixture = () => {
  const liveIdentity = identity(BrokerEnvironment.Live)
  const grant = liveGrantFixture(liveIdentity)
  const authority = mutationAuthorityFixture(liveIdentity, grantedCapitalAuthority(grant))
  const riskDecisionId = '6'.repeat(64)
  const intent: Intent = approvedIntentFixture({
    intentId: '5'.repeat(64),
    riskDecisionId,
    cycleId: '7'.repeat(64),
    decisionHash: '8'.repeat(64),
    clientOrderId: `b1_${'C'.repeat(43)}`,
  })
  const stored = {
    intent,
    decision: approvalFixture(intent, { decisionId: riskDecisionId, inputHash: 'a'.repeat(64) }),
    stateVersion: 4,
    updatedAt: '2026-07-28T07:59:00.002Z',
  } satisfies StoredIntent
  return { authority, grant, intent, stored }
}

const finalAuthorizationFailureTag = <A, E>(exit: Exit.Exit<A, E>): string | undefined => {
  if (Exit.isSuccess(exit)) return undefined
  const failure: unknown = exit.cause.reasons.find(Cause.isFailReason)?.error
  if (failure instanceof BrokerMutationError) return failure.cause?.['tag']
  return typeof failure === 'object' && failure !== null && '_tag' in failure
    ? String((failure as { readonly _tag: unknown })._tag)
    : undefined
}

describe('same-code execution program composition', () => {
  test('uses one program factory for sandbox and live with only injected authority and adapters changed', () => {
    const sandboxIdentity = identity(BrokerEnvironment.Sandbox)
    const liveIdentity = identity(BrokerEnvironment.Live)
    const sandboxAuthority = mutationAuthorityFixture(sandboxIdentity, grantedCapitalAuthority(authorityGenerationHash))
    const grant = liveGrantFixture(liveIdentity)
    const liveAuthority = mutationAuthorityFixture(liveIdentity, grantedCapitalAuthority(grant))

    const sandboxProgram = Result.getOrThrow(makeExecutionProgram(sandboxAuthority, dependencies('sandbox')))
    const liveProgram = Result.getOrThrow(makeExecutionProgram(liveAuthority, dependencies('live')))

    expect(sandboxProgram.schemaVersion).toBe('bayn.execution-program.v1')
    expect(liveProgram.schemaVersion).toBe(sandboxProgram.schemaVersion)
    expect(sandboxProgram.authority.brokerIdentity.environment).toBe(BrokerEnvironment.Sandbox)
    expect(liveProgram.authority.brokerIdentity.environment).toBe(BrokerEnvironment.Live)
    expect(sandboxProgram.authority.capitalAuthority._tag).toBe(CapitalAuthorityKind.Granted)
    expect(liveProgram.authority.capitalAuthority._tag).toBe(CapitalAuthorityKind.Granted)
  })

  test('preserves the expired-entry admission token through the program and prevents rejected cancellation I/O', async () => {
    const fixture = finalLiveFixture()
    const stored: StoredIntent = { ...fixture.stored, intent: { ...fixture.intent, state: IntentState.Acknowledged } }
    const parentId = '61e69015-8549-4bfd-b9c3-01e75843f47d'
    const accepted: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: 'a'.repeat(64),
      mutationId: Result.getOrThrow(mutationIdResult(stored.intent.intentId, MutationOperation.Submit)),
      intentId: stored.intent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitAccepted,
      requestHash: 'b'.repeat(64),
      consistencyDelayMs: 1_000,
      brokerOrderId: parentId,
      occurredAt: observedAt,
    }
    const admission = {
      accountId,
      authorityGenerationHash,
      authorityVersion: 2,
      intentId: stored.intent.intentId,
      clientOrderId: stored.intent.clientOrderId,
      brokerOrderId: parentId,
      observedAt,
      validUntil: '2026-07-28T08:00:30.000Z',
    }
    const rejected = new MutationStoreError({
      operation: 'begin-cancel',
      failure: 'authority',
      message: 'expired-entry authority changed',
    })
    let deletions = 0
    let admissions = 0
    const defaults = dependencies('expired-entry-cancel')
    const program = Result.getOrThrow(
      makeExecutionProgram(fixture.authority, {
        ...defaults,
        intentStore: { ...defaults.intentStore, read: () => Effect.succeed(Option.some(stored)) },
        mutationStore: {
          ...defaults.mutationStore,
          latest: (_id, operation) => Effect.succeed(operation === MutationOperation.Submit ? accepted : undefined),
          beginCancel: (id, _hash, brokerId, _delay, _at, token) => {
            admissions += 1
            expect([id, brokerId, token]).toEqual([stored.intent.intentId, parentId, admission])
            return Effect.fail(rejected)
          },
        },
        brokerMutation: {
          ...defaults.brokerMutation,
          cancel: () => {
            deletions += 1
            return Effect.die('rejected admission cannot reach broker I/O')
          },
        },
      }),
    )
    expect(
      await Effect.runPromise(program.cancel(stored.intent.intentId, 1_000, admission).pipe(Effect.result)),
    ).toEqual(Result.fail(rejected))
    expect([admissions, deletions]).toEqual([1, 0])
  })

  test('cannot construct a mutation program from read-only authority', () => {
    const readOnly = Result.getOrThrow(
      makeExecutionAuthority({
        brokerIdentity: identity(BrokerEnvironment.Sandbox),
        brokerAccess: BrokerAccess.ReadOnly,
        capitalAuthority: noCapitalAuthority,
        strategy,
        observedAt,
      }),
    )

    expect(makeExecutionProgram(readOnly, dependencies('read-only'))).toEqual(
      Result.fail({
        _tag: 'ExecutionProgramRequiresMutationAuthority',
        brokerAccess: BrokerAccess.ReadOnly,
      }),
    )
  })

  test('does not report a native cancellation as accepted without a durable receipt', async () => {
    const fixture = finalLiveFixture()
    const brokerOrderId = 'native-protection-child'
    const command = {
      intentId: fixture.intent.intentId,
      accountId,
      brokerOrderId,
      requestedAt: observedAt,
    } as const
    const brokerReceipt = {
      requestHash: Result.getOrThrow(canonicalHashV1Result({ operation: MutationOperation.Cancel, brokerOrderId })),
      brokerOrderId,
      evidence: {
        requestId: 'native-protection-cancel-test',
        status: 204,
        contentHash: Result.getOrThrow(canonicalHashV1Result(null)),
        observedAt,
      },
    } as const
    let cancelCalls = 0
    const program = Result.getOrThrow(
      makeExecutionProgram(fixture.authority, {
        ...dependencies('native-cancel'),
        brokerMutation: {
          ...dependencies('native-cancel').brokerMutation,
          cancel: () =>
            Effect.sync(() => {
              cancelCalls += 1
              return brokerReceipt
            }),
        },
        intentStore: {
          beginProtectionCancel: () => Effect.succeed({ _tag: 'New', command } as const),
          recordProtectionCancelAccepted: () => Effect.succeed({ _tag: 'PendingUnknown', command } as const),
        } as unknown as ExecutionProgramDependencies['intentStore'],
      }),
    )

    const result = await Effect.runPromise(
      program.cancelProtectionOrder(fixture.intent.intentId, brokerOrderId, undefined),
    )

    expect(result).toEqual({ _tag: 'PendingUnknown', command })
    expect(cancelCalls).toBe(1)
  })

  test('cancelProtectionOrder invalidates brokerStateCache in ensuring even when broker cancel fails', async () => {
    const fixture = finalLiveFixture()
    const brokerOrderId = 'native-protection-child-fail'
    const command = {
      intentId: fixture.intent.intentId,
      accountId,
      brokerOrderId,
      requestedAt: observedAt,
    } as const
    let invalidations = 0
    const cancelFailure = invalidRequest({
      operation: MutationOperation.Cancel,
      message: 'broker cancel failed',
    })
    const program = Result.getOrThrow(
      makeExecutionProgram(fixture.authority, {
        ...dependencies('native-cancel-ensuring'),
        brokerStateCache: {
          ...dependencies('native-cancel-ensuring').brokerStateCache,
          invalidate: Effect.sync(() => {
            invalidations += 1
          }),
        },
        brokerMutation: {
          ...dependencies('native-cancel-ensuring').brokerMutation,
          cancel: () => Effect.fail(cancelFailure),
        },
        intentStore: {
          beginProtectionCancel: () => Effect.succeed({ _tag: 'New', command } as const),
          recordProtectionCancelAccepted: () => Effect.die('must not record receipt on cancel failure'),
        } as unknown as ExecutionProgramDependencies['intentStore'],
      }),
    )

    const exit = await Effect.runPromiseExit(
      program.cancelProtectionOrder(fixture.intent.intentId, brokerOrderId, undefined),
    )

    expect(Exit.isFailure(exit)).toBe(true)
    expect(invalidations).toBe(2)
  })

  test('cancelProtectionOrder re-samples observedAt after fresh.orderById and skips duplicate DELETE when pass 2 stays PendingUnknown', async () => {
    const fixture = finalLiveFixture()
    const brokerOrderId = 'native-protection-partial'
    const firstAt = observedAt
    const secondAt = new Date(Date.parse(observedAt) + 250).toISOString()
    const command = {
      intentId: fixture.intent.intentId,
      accountId,
      brokerOrderId,
      requestedAt: new Date(Date.parse(observedAt) - 5_000).toISOString(),
    } as const
    let clockCalls = 0
    let cancelCalls = 0
    const seenObservedAt: string[] = []
    const seenStartedAt: (string | undefined)[] = []
    const baseDeps = dependencies('native-cancel-resample')
    const partialOrderById: BrokerReadShape['orderById'] = () =>
      Effect.succeed({
        value: {
          schemaVersion: 'bayn.alpaca-order.v1',
          brokerOrderId,
          clientOrderId: 'client-order-1',
          accountId,
          assetId: 'asset-1',
          assetClass: AssetClass.UsEquity,
          symbol: 'AAPL',
          side: OrderSide.Sell,
          orderType: OrderType.StopLimit,
          timeInForce: TimeInForce.Day,
          extendedHours: false,
          quantityAtoms: '1000000000',
          filledQuantityAtoms: '500000000',
          status: 'partially_filled',
          createdAt: firstAt,
          updatedAt: secondAt,
          submittedAt: firstAt,
          observedAt: secondAt,
        } as never,
        evidence: {
          requestId: 'readback-1',
          status: 200,
          contentHash: Result.getOrThrow(canonicalHashV1Result({ brokerOrderId, at: secondAt })),
          observedAt: secondAt,
        },
      })
    const customBrokerRead: BrokerReadShape = {
      ...baseDeps.brokerRead,
      orderById: partialOrderById,
      ...(baseDeps.brokerRead.projection === undefined
        ? {}
        : {
            projection: {
              ...baseDeps.brokerRead.projection,
              fresh: {
                ...baseDeps.brokerRead.projection.fresh,
                orderById: partialOrderById,
              },
            },
          }),
    }
    const program = Result.getOrThrow(
      makeExecutionProgram(fixture.authority, {
        ...baseDeps,
        currentUtcInstant: Effect.sync(() => (clockCalls++ === 0 ? firstAt : secondAt)),
        brokerRead: customBrokerRead,
        brokerMutation: {
          ...baseDeps.brokerMutation,
          cancel: () =>
            Effect.sync(() => {
              cancelCalls += 1
              return {
                requestHash: Result.getOrThrow(
                  canonicalHashV1Result({ operation: MutationOperation.Cancel, brokerOrderId }),
                ),
                brokerOrderId,
                evidence: {
                  requestId: 'unexpected-cancel',
                  status: 204,
                  contentHash: Result.getOrThrow(canonicalHashV1Result(null)),
                  observedAt: secondAt,
                },
              }
            }),
        },
        intentStore: {
          beginProtectionCancel: (
            _intentId: string,
            _orderId: string,
            at: string,
            _exitTarget: unknown,
            _reanchor: boolean | undefined,
            retry?: { readonly requestedAt: string; readonly startedAt?: string },
          ) =>
            Effect.sync(() => {
              seenObservedAt.push(at)
              seenStartedAt.push(retry?.startedAt)
              return retry === undefined
                ? ({ _tag: 'PendingUnknown', command, verifyWorkingOrder: { parentBrokerOrderId: null } } as const)
                : ({ _tag: 'PendingUnknown', command } as const)
            }),
          recordProtectionCancelAccepted: () => Effect.die('unexpected receipt write'),
        } as unknown as ExecutionProgramDependencies['intentStore'],
      }),
    )

    const result = await Effect.runPromise(
      program.cancelProtectionOrder(fixture.intent.intentId, brokerOrderId, undefined),
    )

    expect(result).toEqual({ _tag: 'PendingUnknown', command })
    expect(seenObservedAt).toEqual([firstAt, secondAt])
    expect(seenStartedAt).toEqual([undefined, firstAt])
    expect(cancelCalls).toBe(0)
  })

  test('protectionCancelCommandScopeMatches matches immutable exit bindings and isolates reanchor scope', () => {
    const exitA = {
      schemaVersion: 'bayn.jev-exit-target.v5',
      cycleId: 'a'.repeat(64),
      entryDecisionHash: '1'.repeat(64),
      sessionDate: '2026-12-21',
      symbols: ['AAPL'],
      observedAt: '2026-12-21T15:00:00.000Z',
      commitDeadlineAt: '2026-12-21T15:01:00.000Z',
    } as never
    const exitARefreshed = {
      schemaVersion: 'bayn.jev-exit-target.v5',
      cycleId: 'a'.repeat(64),
      entryDecisionHash: '1'.repeat(64),
      sessionDate: '2026-12-21',
      symbols: ['AAPL'],
      observedAt: '2026-12-21T15:00:06.000Z',
      commitDeadlineAt: '2026-12-21T15:01:06.000Z',
    } as never
    const exitB = {
      schemaVersion: 'bayn.jev-exit-target.v5',
      cycleId: 'b'.repeat(64),
      entryDecisionHash: '1'.repeat(64),
      sessionDate: '2026-12-21',
      symbols: ['AAPL'],
      observedAt: '2026-12-21T15:00:00.000Z',
      commitDeadlineAt: '2026-12-21T15:01:00.000Z',
    } as never
    expect(
      protectionCancelCommandScopeMatches(
        { exitTarget: null, reanchor: false },
        { exitTarget: undefined, reanchor: false },
      ),
    ).toBe(true)
    expect(
      protectionCancelCommandScopeMatches(
        { exitTarget: null, reanchor: true },
        { exitTarget: undefined, reanchor: true },
      ),
    ).toBe(true)
    expect(
      protectionCancelCommandScopeMatches(
        { exitTarget: null, reanchor: true },
        { exitTarget: undefined, reanchor: false },
      ),
    ).toBe(false)
    expect(
      protectionCancelCommandScopeMatches(
        { exitTarget: exitA, reanchor: false },
        { exitTarget: exitARefreshed, reanchor: false },
      ),
    ).toBe(true)
    expect(
      protectionCancelCommandScopeMatches(
        { exitTarget: exitA, reanchor: false },
        { exitTarget: exitB, reanchor: false },
      ),
    ).toBe(false)
    expect(
      protectionCancelCommandScopeMatches(
        { exitTarget: exitA, reanchor: false },
        { exitTarget: undefined, reanchor: false },
      ),
    ).toBe(true)
    expect(
      protectionCancelCommandScopeMatches(
        { exitTarget: exitA, reanchor: false },
        { exitTarget: undefined, reanchor: true },
      ),
    ).toBe(false)
    expect(
      protectionCancelCommandScopeMatches(
        { exitTarget: null, reanchor: false },
        { exitTarget: exitA, reanchor: false },
      ),
    ).toBe(false)
  })

  test('produces the same final core safeguard decision for equal sandbox and live broker facts', async () => {
    const live = finalLiveFixture()
    const sandboxAuthority = mutationAuthorityFixture(
      identity(BrokerEnvironment.Sandbox),
      grantedCapitalAuthority(authorityGenerationHash),
    )

    const decisions: string[] = []
    for (const authority of [sandboxAuthority, live.authority]) {
      let posts = 0
      let accountReads = 0
      const brokerRead = stableBrokerRead()
      const testDependencies: ExecutionProgramDependencies = {
        ...dependencies(authority.brokerIdentity.environment),
        brokerRead: {
          ...brokerRead,
          account: Effect.sync(() => {
            accountReads += 1
            return readResult(brokerAccount({ tradingBlocked: true }))
          }),
        },
        intentStore: {
          read: () => Effect.succeed(Option.some(live.stored)),
        } as unknown as ExecutionProgramDependencies['intentStore'],
        mutationStore: {
          authorizeSubmit: () => Effect.void,
        } as unknown as ExecutionProgramDependencies['mutationStore'],
        writerFence: { check: Effect.void, transaction: (effect) => effect },
        persistedCapitalGrants: {
          read: () => Effect.die(new Error('final authorization must use the locked grant read')),
          lockForSubmit:
            authority.brokerIdentity.environment === BrokerEnvironment.Live
              ? () => Effect.succeed(grantedCapitalAuthority(live.grant))
              : () => Effect.die(new Error('sandbox final authorization must not read a persisted capital grant')),
        },
      }

      const exit = await Effect.runPromise(
        authorizeFinalBrokerSubmit(
          authority,
          live.intent,
          Effect.sync(() => {
            posts += 1
          }),
          testDependencies,
        ).pipe(Effect.exit, Effect.provide(TestClock.layer())),
      )

      const decision = finalAuthorizationFailureTag(exit)
      expect(decision).toBe('BrokerAccountUnavailable')
      if (decision !== undefined) decisions.push(decision)
      expect(accountReads).toBe(1)
      expect(posts).toBe(0)
    }
    expect(decisions).toEqual(['BrokerAccountUnavailable', 'BrokerAccountUnavailable'])
  })

  test.each([
    {
      reason: 'NetExposureLimitExceeded',
      limits: { maxNetExposureMicros: '199999999' },
      broker: () => stableBrokerRead([brokerPosition()]),
    },
    {
      reason: 'DailyTradedNotionalLimitExceeded',
      limits: { maxDailyTradedNotionalMicros: '249999999' },
      broker: () => stableBrokerRead(),
      risk: {
        dailyTradedNotionalMicros: '150000000',
        dayStartEquityMicros: '1000000000',
        peakEquityMicros: '1000000000',
      },
    },
    {
      reason: 'DrawdownLimitExceeded',
      limits: { maxDrawdownMicros: '100000000' },
      broker: () => stableBrokerRead([], brokerAccount({ equityMicros: '899999999', lastEquityMicros: '899999999' })),
      risk: { dailyTradedNotionalMicros: '0', dayStartEquityMicros: '1000000000', peakEquityMicros: '1000000000' },
    },
  ] as const)(
    'rechecks $reason at the final writer fence before any broker post',
    async ({ reason, limits, broker, ...scenario }) => {
      const fixture = finalLiveFixture()
      const boundedPolicy: Policy = { ...riskPolicy, ...limits }
      const policyHash = Result.getOrThrow(canonicalHashV1Result(boundedPolicy))
      const intent: Intent = { ...fixture.intent, policyHash }
      const stored: StoredIntent = { ...fixture.stored, intent, decision: { ...fixture.stored.decision, policyHash } }
      let posts = 0
      let riskContextReads = 0
      const testDependencies: ExecutionProgramDependencies = {
        ...dependencies(reason),
        riskPolicy: boundedPolicy,
        brokerRead: broker(),
        ...('risk' in scenario && scenario.risk !== undefined
          ? {
              readFinalExecutionRiskContext: () =>
                Effect.sync(() => {
                  riskContextReads++
                  return scenario.risk
                }),
            }
          : {}),
        intentStore: intentStoreFixture({ read: () => Effect.succeed(Option.some(stored)) }),
        mutationStore: mutationStoreFixture({ authorizeSubmit: () => Effect.void }),
        writerFence: { check: Effect.void, transaction: (effect) => effect },
        persistedCapitalGrants: {
          read: () => Effect.die(new Error('final authorization must use the locked grant read')),
          lockForSubmit: () => Effect.succeed(grantedCapitalAuthority(fixture.grant)),
        },
      }
      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(observedAt))
          return yield* authorizeFinalBrokerSubmit(
            fixture.authority,
            intent,
            Effect.sync(() => {
              posts += 1
            }),
            testDependencies,
          ).pipe(Effect.exit)
        }).pipe(Effect.provide(TestClock.layer())),
      )
      expect(finalAuthorizationFailureTag(exit)).toBe(reason)
      if ('risk' in scenario) expect(riskContextReads).toBe(1)
      expect(posts).toBe(0)
    },
  )

  test('revalidates a persisted capital grant after broker refresh and before transmission', async () => {
    const fixture = finalLiveFixture()
    let instantReads = 0
    let posts = 0
    const testDependencies: ExecutionProgramDependencies = {
      ...dependencies('live-grant-expiry-during-refresh'),
      intentStore: {
        read: () => Effect.succeed(Option.some(fixture.stored)),
      } as unknown as ExecutionProgramDependencies['intentStore'],
      mutationStore: {
        authorizeSubmit: () => Effect.void,
      } as unknown as ExecutionProgramDependencies['mutationStore'],
      writerFence: { check: Effect.void, transaction: (effect) => effect },
      persistedCapitalGrants: {
        read: () => Effect.die(new Error('final authorization must use the locked grant read')),
        lockForSubmit: () => Effect.succeed(grantedCapitalAuthority(fixture.grant)),
      },
      currentUtcInstant: Effect.sync(() => {
        instantReads += 1
        return instantReads === 1 ? observedAt : fixture.grant.validUntil
      }),
    }

    const exit = await Effect.runPromise(
      authorizeFinalBrokerSubmit(
        fixture.authority,
        fixture.intent,
        Effect.sync(() => {
          posts += 1
        }),
        testDependencies,
      ).pipe(Effect.exit, Effect.provide(TestClock.layer())),
    )

    expect(finalAuthorizationFailureTag(exit)).toBe('PersistedGrantExpired')
    expect(instantReads).toBe(2)
    expect(posts).toBe(0)
  })

  test('rejects broker state that expires during final authorization before transmission', async () => {
    const fixture = finalLiveFixture()
    let posts = 0
    const testDependencies: ExecutionProgramDependencies = {
      ...dependencies('broker-state-expiry-during-final-authorization'),
      brokerRead: stableBrokerRead([], brokerAccount({ observedAt })),
      intentStore: {
        read: () => Effect.succeed(Option.some(fixture.stored)),
      } as unknown as ExecutionProgramDependencies['intentStore'],
      mutationStore: {
        authorizeSubmit: () => Effect.void,
      } as unknown as ExecutionProgramDependencies['mutationStore'],
      writerFence: { check: Effect.void, transaction: (effect) => effect },
      persistedCapitalGrants: {
        read: () => Effect.die(new Error('final authorization must use the locked grant read')),
        lockForSubmit: () => Effect.succeed(grantedCapitalAuthority(fixture.grant)),
      },
      currentUtcInstant: Effect.succeed('2026-07-28T08:05:00.000Z'),
    }

    const exit = await Effect.runPromise(
      authorizeFinalBrokerSubmit(
        fixture.authority,
        fixture.intent,
        Effect.sync(() => {
          posts += 1
        }),
        testDependencies,
      ).pipe(Effect.exit, Effect.provide(TestClock.layer())),
    )

    expect(finalAuthorizationFailureTag(exit)).toBe('BrokerStateStale')
    expect(posts).toBe(0)
  })

  test('revalidates the execution window after broker refresh and before transmission', async () => {
    const fixture = finalLiveFixture()
    const sandboxAuthority = mutationAuthorityFixture(
      identity(BrokerEnvironment.Sandbox),
      grantedCapitalAuthority(authorityGenerationHash),
    )
    const expiresAt = '2026-07-28T08:00:00.020Z'
    let measuredNow = observedAt
    let brokerReads = 0
    let posts = 0
    const testDependencies: ExecutionProgramDependencies = {
      ...dependencies('execution-window-expiry-during-refresh'),
      brokerRead: {
        ...stableBrokerRead(),
        account: Effect.sync(() => {
          brokerReads += 1
          measuredNow = expiresAt
          return readResult(brokerAccount())
        }),
      },
      intentStore: {
        read: () => Effect.succeed(Option.some(fixture.stored)),
      } as unknown as ExecutionProgramDependencies['intentStore'],
      mutationStore: {
        authorizeSubmit: () => Effect.void,
      } as unknown as ExecutionProgramDependencies['mutationStore'],
      writerFence: { check: Effect.void, transaction: (effect) => effect },
      currentUtcInstant: Effect.sync(() => measuredNow),
      entrySubmitExpiresAt: expiresAt,
      isCloseOnlyIntent: () => Effect.succeed(false),
    }

    const exit = await Effect.runPromise(
      authorizeFinalBrokerSubmit(
        sandboxAuthority,
        fixture.intent,
        Effect.sync(() => {
          posts += 1
        }),
        testDependencies,
      ).pipe(Effect.exit, Effect.provide(TestClock.layer())),
    )

    expect(finalAuthorizationFailureTag(exit)).toBe('ExecutionWindowExpired')
    expect(brokerReads).toBe(1)
    expect(posts).toBe(0)
  })

  test('fails closed before submission when close-only classification is unavailable', async () => {
    const fixture = finalLiveFixture()
    const classificationFailure = { _tag: 'ExecutionCloseClassificationUnavailable' as const }
    const program = Result.getOrThrow(
      makeExecutionProgram(fixture.authority, {
        ...dependencies('close-classification-failure'),
        isCloseOnlyIntent: () => Effect.fail(classificationFailure),
      }),
    )

    const exit = await Effect.runPromise(
      program.submit(fixture.intent.intentId, 1_000, '2026-07-28T08:30:00.000Z').pipe(Effect.exit),
    )

    expect(finalAuthorizationFailureTag(exit)).toBe(classificationFailure._tag)
  })

  test('reuses one transaction-stable intent read across every final risk check', async () => {
    const fixture = finalLiveFixture()
    const trace: string[] = []
    let intentReads = 0
    let posts = 0
    const brokerRead = stableBrokerRead()
    const testDependencies: ExecutionProgramDependencies = {
      ...dependencies('transaction-stable-final-risk'),
      brokerRead: {
        ...brokerRead,
        account: Effect.sync(() => trace.push('account')).pipe(Effect.andThen(brokerRead.account)),
      },
      intentStore: {
        read: () =>
          Effect.sync(() => {
            intentReads += 1
            trace.push('intent')
            return Option.some(fixture.stored)
          }),
      } as unknown as ExecutionProgramDependencies['intentStore'],
      mutationStore: {
        authorizeSubmit: () => Effect.void,
      } as unknown as ExecutionProgramDependencies['mutationStore'],
      writerFence: { check: Effect.void, transaction: (effect) => effect },
      persistedCapitalGrants: {
        read: () => Effect.die(new Error('final authorization must use the locked grant read')),
        lockForSubmit: () => Effect.succeed(grantedCapitalAuthority(fixture.grant)),
      },
    }

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(observedAt))
        yield* authorizeFinalBrokerSubmit(
          fixture.authority,
          fixture.intent,
          Effect.sync(() => {
            trace.push('submit')
            posts += 1
          }),
          testDependencies,
        )
      }).pipe(Effect.provide(TestClock.layer())),
    )

    expect(intentReads).toBe(1)
    expect(trace).toEqual(['intent', 'account', 'submit'])
    expect(posts).toBe(1)
  })

  test('rejects a risk-policy binding mismatch before broker or grant I/O', async () => {
    const fixture = finalLiveFixture()
    const authority = mutationAuthorityFixture(
      identity(BrokerEnvironment.Sandbox),
      grantedCapitalAuthority(authorityGenerationHash),
    )
    const intent = { ...fixture.intent, policyHash: '0'.repeat(64) }
    const stored = {
      ...fixture.stored,
      intent,
      decision: { ...fixture.stored.decision, policyHash: intent.policyHash },
    }
    let posts = 0
    const testDependencies: ExecutionProgramDependencies = {
      ...dependencies('policy-mismatch'),
      brokerRead: {} as ExecutionProgramDependencies['brokerRead'],
      intentStore: {
        read: () => Effect.succeed(Option.some(stored)),
      } as unknown as ExecutionProgramDependencies['intentStore'],
      mutationStore: {
        authorizeSubmit: () => Effect.void,
      } as unknown as ExecutionProgramDependencies['mutationStore'],
      writerFence: { check: Effect.void, transaction: (effect) => effect },
    }

    const exit = await Effect.runPromise(
      authorizeFinalBrokerSubmit(
        authority,
        intent,
        Effect.sync(() => {
          posts += 1
        }),
        testDependencies,
      ).pipe(Effect.exit, Effect.provide(TestClock.layer())),
    )

    expect(finalAuthorizationFailureTag(exit)).toBe('ExecutionRiskPolicyHashMismatch')
    expect(posts).toBe(0)
  })

  test('expires PAPER submission authority at runtime while allowing only a precommitted close intent', async () => {
    const sandboxIdentity = identity(BrokerEnvironment.Sandbox)
    const authority = mutationAuthorityFixture(sandboxIdentity, grantedCapitalAuthority(authorityGenerationHash))

    const { intent: sourceIntent, stored: sourceStored } = finalLiveFixture()
    const intent: Intent = { ...sourceIntent, side: OrderSide.Sell }
    const stored: StoredIntent = { ...sourceStored, intent }
    const episodeExpiresAt = '2026-07-28T08:01:00.000Z'
    const closeExpiresAt = '2026-07-28T08:16:00.000Z'
    const afterEntryBeforeClose = '2026-07-28T08:02:00.000Z'
    const afterClose = '2026-07-28T08:17:00.000Z'
    let posts = 0
    let authorizedCloseOnly: boolean | undefined
    const shared: ExecutionProgramDependencies = {
      ...dependencies('paper-lease'),
      brokerRead: stableBrokerRead([brokerPosition()]),
      intentStore: {
        read: () => Effect.succeed(Option.some(stored)),
      } as unknown as ExecutionProgramDependencies['intentStore'],
      mutationStore: {
        authorizeSubmit: (_intentId: string, closeOnly?: boolean) => {
          authorizedCloseOnly = closeOnly
          return Effect.void
        },
      } as unknown as ExecutionProgramDependencies['mutationStore'],
      writerFence: {
        check: Effect.void,
        transaction: (effect) => effect,
      },
      currentUtcInstant: Effect.succeed(afterEntryBeforeClose),
      entrySubmitExpiresAt: episodeExpiresAt,
      closeSubmitExpiresAt: closeExpiresAt,
    }

    const denied = await Effect.runPromise(
      authorizeFinalBrokerSubmit(
        authority,
        intent,
        Effect.sync(() => {
          posts += 1
        }),
        { ...shared, isCloseOnlyIntent: () => Effect.succeed(false) },
      ).pipe(Effect.exit, Effect.provide(TestClock.layer())),
    )
    expect(finalAuthorizationFailureTag(denied)).toBe('ExecutionWindowExpired')
    expect(authorizedCloseOnly).toBe(false)
    expect(posts).toBe(0)

    const closed = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(afterEntryBeforeClose))
        return yield* authorizeFinalBrokerSubmit(
          authority,
          intent,
          Effect.sync(() => {
            posts += 1
          }),
          { ...shared, isCloseOnlyIntent: () => Effect.succeed(true) },
        )
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(closed).toBeUndefined()
    expect(authorizedCloseOnly).toBe(true)
    expect(posts).toBe(1)

    const closeExpired = await Effect.runPromise(
      authorizeFinalBrokerSubmit(
        authority,
        intent,
        Effect.sync(() => {
          posts += 1
        }),
        {
          ...shared,
          currentUtcInstant: Effect.succeed(afterClose),
          isCloseOnlyIntent: () => Effect.succeed(true),
        },
      ).pipe(Effect.exit, Effect.provide(TestClock.layer())),
    )
    expect(finalAuthorizationFailureTag(closeExpired)).toBe('ExecutionWindowExpired')
    expect(posts).toBe(1)
  })

  test('preserves policy limit exemptions for a verified close in a mixed-sign account', async () => {
    const authority = mutationAuthorityFixture(
      identity(BrokerEnvironment.Sandbox),
      grantedCapitalAuthority(authorityGenerationHash),
    )
    const source = finalLiveFixture()
    const closePolicy: Policy = {
      ...riskPolicy,
      maxOrderNotionalMicros: '99999999',
      maxDailyLossMicros: '99999999',
    }
    const policyHash = Result.getOrThrow(canonicalHashV1Result(closePolicy))
    const intent: Intent = { ...source.intent, side: OrderSide.Sell, policyHash }
    const stored: StoredIntent = {
      ...source.stored,
      intent,
      decision: { ...source.stored.decision, policyHash },
    }
    let posts = 0
    const testDependencies: ExecutionProgramDependencies = {
      ...dependencies('close-policy-exemption'),
      riskPolicy: closePolicy,
      brokerRead: stableBrokerRead(
        [brokerPosition()],
        brokerAccount({ lastEquityMicros: '1100000000', equityMicros: '1000000000' }),
      ),
      intentStore: {
        read: () => Effect.succeed(Option.some(stored)),
      } as unknown as ExecutionProgramDependencies['intentStore'],
      mutationStore: {
        authorizeSubmit: () => Effect.void,
      } as unknown as ExecutionProgramDependencies['mutationStore'],
      writerFence: { check: Effect.void, transaction: (effect) => effect },
      isCloseOnlyIntent: () => Effect.succeed(true),
    }

    const exit = await Effect.runPromise(
      authorizeFinalBrokerSubmit(
        authority,
        intent,
        Effect.sync(() => {
          posts += 1
        }),
        testDependencies,
      ).pipe(Effect.exit, Effect.provide(TestClock.layer())),
    )

    expect(exit._tag).toBe('Success')
    expect(posts).toBe(1)

    const shortElsewhere = await Effect.runPromise(
      authorizeFinalBrokerSubmit(
        authority,
        intent,
        Effect.sync(() => {
          posts += 1
        }),
        {
          ...testDependencies,
          brokerRead: stableBrokerRead([
            brokerPosition(),
            brokerPosition({
              assetId: '7781125b-04ba-4fcb-903f-ad4c34eb6832',
              symbol: 'NVDA',
              side: PositionSide.Short,
              quantityAtoms: '-2000000000',
              marketValueMicros: '-200000000',
            }),
          ]),
        },
      ).pipe(Effect.exit, Effect.provide(TestClock.layer())),
    )

    expect(shortElsewhere._tag).toBe('Success')
    expect(posts).toBe(2)
  })

  test.each([
    {
      side: OrderSide.Sell,
      mark: '100000000',
      orderLimit: '99999999',
      lossLimit: '100000000',
      failure: 'OrderNotionalLimitExceeded',
    },
    ...[OrderSide.Sell, OrderSide.Buy].flatMap((side) => [
      { side, mark: '40000000', orderLimit: '100000000', lossLimit: '100000000', failure: undefined },
      { side, mark: '40000000', orderLimit: '99999999', lossLimit: '100000000', failure: 'OrderNotionalLimitExceeded' },
      { side, mark: '40000000', orderLimit: '100000000', lossLimit: '99999999', failure: 'DailyLossLimitExceeded' },
    ]),
  ])('locked grant $side at $mark, caps $orderLimit/$lossLimit', async (scenario) => {
    const { side, mark, orderLimit, lossLimit, failure } = scenario
    const liveIdentity = identity(BrokerEnvironment.Live)
    const grant = liveGrantFixture(liveIdentity, {
      maxOrderNotionalMicros: orderLimit,
      maxDailyLossMicros: lossLimit,
    })
    const authority = mutationAuthorityFixture(liveIdentity, grantedCapitalAuthority(grant))
    const source = finalLiveFixture()
    const intent: Intent = { ...source.intent, side }
    const stored: StoredIntent = { ...source.stored, intent }
    let posts = 0
    const testDependencies: ExecutionProgramDependencies = {
      ...dependencies('close-grant-cap'),
      brokerRead: stableBrokerRead(
        [
          brokerPosition({
            marketPriceMicros: mark,
            marketValueMicros: side === OrderSide.Buy ? '-' + mark : mark,
            ...(side === OrderSide.Buy
              ? { side: PositionSide.Short, quantityAtoms: '-1000000000', costBasisMicros: '-100000000' }
              : {}),
          }),
        ],
        brokerAccount({ lastEquityMicros: '1100000000', buyingPowerMicros: '0' }),
      ),
      intentStore: {
        read: () => Effect.succeed(Option.some(stored)),
      } as unknown as ExecutionProgramDependencies['intentStore'],
      mutationStore: {
        authorizeSubmit: () => Effect.void,
      } as unknown as ExecutionProgramDependencies['mutationStore'],
      writerFence: { check: Effect.void, transaction: (effect) => effect },
      persistedCapitalGrants: {
        read: () => Effect.die(new Error('final authorization must use the locked grant read')),
        lockForSubmit: () => Effect.succeed(grantedCapitalAuthority(grant)),
      },
      isCloseOnlyIntent: () => Effect.succeed(true),
    }

    const exit = await Effect.runPromise(
      authorizeFinalBrokerSubmit(
        authority,
        intent,
        Effect.sync(() => {
          posts += 1
        }),
        testDependencies,
      ).pipe(Effect.exit, Effect.provide(TestClock.layer())),
    )

    expect(finalAuthorizationFailureTag(exit)).toBe(failure)
    expect(exit._tag).toBe(failure === undefined ? 'Success' : 'Failure')
    expect(posts).toBe(failure === undefined ? 1 : 0)
  })

  test('rechecks risk expiry after a blocking live-grant lock and performs zero broker posts', async () => {
    const liveIdentity = identity(BrokerEnvironment.Live)
    const expiresAt = '2026-07-28T08:00:00.010Z'
    const grant = liveGrantFixture(liveIdentity)
    const authority = mutationAuthorityFixture(liveIdentity, grantedCapitalAuthority(grant))
    const intentId = 'a'.repeat(64)
    const decisionId = 'b'.repeat(64)
    const intent: Intent = approvedIntentFixture({
      intentId,
      riskDecisionId: decisionId,
      cycleId: 'c'.repeat(64),
      decisionHash: 'd'.repeat(64),
      clientOrderId: `b1_${'A'.repeat(43)}`,
    })
    const decision: RiskDecision = approvalFixture(intent, { decisionId, inputHash: 'f'.repeat(64), expiresAt })
    const stored: StoredIntent = {
      intent,
      decision,
      stateVersion: 4,
      updatedAt: '2026-07-28T07:59:00.002Z',
    }
    let reads = 0
    let locks = 0
    let posts = 0
    const testDependencies: ExecutionProgramDependencies = {
      ...dependencies('final-risk'),
      intentStore: {
        protectionForCycle: () => Effect.succeed([]),
        beginProtectionCancel: () => Effect.die(new Error('unexpected protection cancellation')),
        recordProtectionCancelAccepted: () => Effect.die(new Error('unexpected protection cancellation acceptance')),
        commit: () => Effect.die(new Error('final risk proof must not commit')),
        read: () =>
          Effect.sync(() => {
            reads += 1
            return Option.some(stored)
          }),
      },
      mutationStore: {
        authorizeSubmit: () => Effect.void,
      } as unknown as ExecutionProgramDependencies['mutationStore'],
      writerFence: {
        check: Effect.void,
        transaction: (effect) => effect,
      },
      persistedCapitalGrants: {
        read: () => Effect.die(new Error('final risk proof must use the locked grant read')),
        lockForSubmit: () =>
          Effect.sync(() => {
            locks += 1
          }).pipe(Effect.andThen(TestClock.setTime(Date.parse(expiresAt))), Effect.as(grantedCapitalAuthority(grant))),
      },
      currentUtcInstant: Clock.currentTimeMillis.pipe(Effect.map((instant) => new Date(instant).toISOString())),
    }

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(expiresAt) - 1)
        return yield* authorizeFinalBrokerSubmit(
          authority,
          intent,
          Effect.sync(() => {
            posts += 1
          }),
          testDependencies,
        ).pipe(Effect.exit)
      }).pipe(Effect.provide(TestClock.layer())),
    )

    expect(Exit.isFailure(exit)).toBe(true)
    expect(finalAuthorizationFailureTag(exit)).toBe('ExpiredRiskDecision')
    expect(reads).toBe(1)
    expect(locks).toBe(1)
    expect(posts).toBe(0)
  })

  test('rejects a post-lock position snapshot change with zero broker posts', async () => {
    const { authority, grant, intent, stored } = finalLiveFixture()
    const trace: string[] = []
    let positionReads = 0
    let posts = 0
    const unusedRead = Effect.die(new Error('post-lock position proof used an unrelated broker read'))
    const brokerRead: BrokerReadShape = {
      account: Effect.sync(() => {
        trace.push('account')
        return readResult(brokerAccount())
      }),
      accountConfiguration: unusedRead,
      assetBySymbol: (symbol) => Effect.succeed(readResult(brokerAssetFixture(symbol, observedAt))),
      positions: Effect.sync(() => {
        trace.push('positions')
        positionReads += 1
        return readResult(positionReads === 1 ? [] : [brokerPosition()])
      }),
      orders: () =>
        Effect.sync(() => {
          trace.push('orders')
          return readResult([])
        }),
      orderById: () => unusedRead,
      orderByClientId: () => unusedRead,
      feeActivities: () => unusedRead,
      fillActivities: () => unusedRead,
      marketCalendar: () => unusedRead,
    }
    const testDependencies: ExecutionProgramDependencies = {
      ...dependencies('post-lock-position'),
      brokerRead,
      intentStore: {
        protectionForCycle: () => Effect.succeed([]),
        beginProtectionCancel: () => Effect.die(new Error('unexpected protection cancellation')),
        recordProtectionCancelAccepted: () => Effect.die(new Error('unexpected protection cancellation acceptance')),
        commit: () => Effect.die(new Error('post-lock position proof must not commit')),
        read: () => Effect.succeed(Option.some(stored)),
      },
      mutationStore: { authorizeSubmit: () => Effect.void } as unknown as ExecutionProgramDependencies['mutationStore'],
      writerFence: { check: Effect.void, transaction: (effect) => effect },
      persistedCapitalGrants: {
        read: () => Effect.die(new Error('post-lock position proof must use the locked grant read')),
        lockForSubmit: () =>
          Effect.sync(() => {
            trace.push('lock')
            return grantedCapitalAuthority(grant)
          }),
      },
      currentUtcInstant: Effect.succeed(observedAt),
    }

    const exit = await Effect.runPromise(
      authorizeFinalBrokerSubmit(
        authority,
        intent,
        Effect.sync(() => {
          posts += 1
        }),
        testDependencies,
      ).pipe(Effect.exit, Effect.provide(TestClock.layer())),
    )

    expect(finalAuthorizationFailureTag(exit)).toBe('BrokerPositionSnapshotChanged')
    expect(trace).toEqual(['positions', 'orders', 'positions', 'orders', 'account'])
    expect(posts).toBe(0)
  })

  test('does not require an unavailable quote after the broker snapshot is stable', async () => {
    const { authority, grant, intent, stored } = finalLiveFixture()
    const trace: string[] = []
    let posts = 0
    const unusedRead = Effect.die(new Error('post-lock quote proof used an unrelated broker read'))
    const brokerRead: BrokerReadShape = {
      account: Effect.sync(() => {
        trace.push('account')
        return readResult(brokerAccount())
      }),
      accountConfiguration: unusedRead,
      assetBySymbol: (symbol) => Effect.succeed(readResult(brokerAssetFixture(symbol, observedAt))),
      positions: Effect.sync(() => {
        trace.push('positions')
        return readResult([])
      }),
      orders: () =>
        Effect.sync(() => {
          trace.push('orders')
          return readResult([])
        }),
      orderById: () => unusedRead,
      orderByClientId: () => unusedRead,
      feeActivities: () => unusedRead,
      fillActivities: () => unusedRead,
      marketCalendar: () => unusedRead,
    }
    const authorizationObservedAt = '2026-07-28T08:00:06.000Z'
    const testDependencies: ExecutionProgramDependencies = {
      ...dependencies('post-lock-quote'),
      brokerRead,
      intentStore: {
        protectionForCycle: () => Effect.succeed([]),
        beginProtectionCancel: () => Effect.die(new Error('unexpected protection cancellation')),
        recordProtectionCancelAccepted: () => Effect.die(new Error('unexpected protection cancellation acceptance')),
        commit: () => Effect.die(new Error('post-lock quote proof must not commit')),
        read: () => Effect.succeed(Option.some(stored)),
      },
      mutationStore: { authorizeSubmit: () => Effect.void } as unknown as ExecutionProgramDependencies['mutationStore'],
      writerFence: { check: Effect.void, transaction: (effect) => effect },
      persistedCapitalGrants: {
        read: () => Effect.die(new Error('post-lock quote proof must use the locked grant read')),
        lockForSubmit: () =>
          Effect.sync(() => {
            trace.push('lock')
            return grantedCapitalAuthority(grant)
          }),
      },
      currentUtcInstant: Effect.succeed(authorizationObservedAt),
    }

    const exit = await Effect.runPromise(
      authorizeFinalBrokerSubmit(
        authority,
        intent,
        Effect.sync(() => {
          posts += 1
        }),
        testDependencies,
      ).pipe(Effect.exit, Effect.provide(TestClock.layer())),
    )

    expect(exit._tag).toBe('Success')
    expect(trace).toEqual(['positions', 'orders', 'positions', 'orders', 'account', 'lock'])
    expect(posts).toBe(1)
  })

  test('a pre-transmit TX 2 fence failure never dispatches to the broker and never synthesizes unknownOutcome', async () => {
    const sandboxIdentity = identity(BrokerEnvironment.Sandbox)
    const authority = mutationAuthorityFixture(sandboxIdentity, grantedCapitalAuthority(authorityGenerationHash))
    const intentId = '7'.repeat(64)
    const decisionId = '8'.repeat(64)
    const intent: Intent = approvedIntentFixture({
      intentId,
      riskDecisionId: decisionId,
      cycleId: '9'.repeat(64),
      decisionHash: 'a'.repeat(64),
      clientOrderId: `b1_${'B'.repeat(43)}`,
    })
    const decision: RiskDecision = approvalFixture(intent, {
      decisionId,
      inputHash: 'c'.repeat(64),
      expiresAt: '2026-07-28T08:01:00.000Z',
    })
    const stored: StoredIntent = {
      intent,
      decision,
      stateVersion: 4,
      updatedAt: '2026-07-28T07:59:00.002Z',
    }
    let posts = 0
    const commitFailure = new WriterFenceError({
      failure: 'unavailable',
      operation: 'transaction',
      message: 'injected TX 2 commit acknowledgement loss',
    })
    const testDependencies: ExecutionProgramDependencies = {
      ...dependencies('pre-transmit-tx2-fence-failure'),
      intentStore: {
        protectionForCycle: () => Effect.succeed([]),
        beginProtectionCancel: () => Effect.die(new Error('unexpected protection cancellation')),
        recordProtectionCancelAccepted: () => Effect.die(new Error('unexpected protection cancellation acceptance')),
        commit: () => Effect.die(new Error('pre-transmit proof must not commit an intent')),
        read: () => Effect.succeed(Option.some(stored)),
      },
      mutationStore: {
        authorizeSubmit: () => Effect.void,
      } as unknown as ExecutionProgramDependencies['mutationStore'],
      writerFence: {
        check: Effect.void,
        transaction: (effect) => effect.pipe(Effect.andThen(Effect.fail(commitFailure))),
      },
      currentUtcInstant: Effect.succeed(observedAt),
    }

    const authorize = authorizeFinalBrokerSubmit(
      authority,
      intent,
      Effect.sync(() => {
        posts += 1
      }),
      testDependencies,
    ).pipe(Effect.flip)
    const [firstFailure, secondFailure] = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(observedAt))
        return yield* Effect.all([authorize, authorize])
      }).pipe(Effect.provide(TestClock.layer())),
    )

    expect(posts).toBe(0)
    expect(firstFailure).toBe(commitFailure)
    expect(secondFailure).toBe(commitFailure)
  })

  test('guards pre-wire submission deadline and submit lease expiry after TX 2 releases WriterFence', async () => {
    const fixture = finalLiveFixture()
    const sandboxAuthority = mutationAuthorityFixture(
      identity(BrokerEnvironment.Sandbox),
      grantedCapitalAuthority(authorityGenerationHash),
    )
    const leases: Array<{ readonly intentId: string; readonly accountId: string; readonly leaseExpiresAt: string }> = []
    let posts = 0
    let fenceDepth = 0
    let preWireFenceDepth: number | undefined
    let callCount = 0
    const leaseDurationMs = 35_000
    const afterLeaseExpiry = new Date(Date.parse(observedAt) + leaseDurationMs).toISOString()

    const exit = await Effect.runPromiseExit(
      authorizeFinalBrokerSubmit(
        sandboxAuthority,
        fixture.intent,
        Effect.sync(() => {
          preWireFenceDepth = fenceDepth
          posts += 1
        }),
        {
          ...dependencies('pre-wire-lease-guard'),
          submitLeaseDurationMs: leaseDurationMs,
          intentStore: intentStoreFixture({ read: () => Effect.succeed(Option.some(fixture.stored)) }),
          mutationStore: mutationStoreFixture({
            authorizeSubmit: () => Effect.void,
            acquireSubmitLease: (intentId, accountId, leaseExpiresAt) =>
              Effect.sync(() => {
                expect(fenceDepth).toBe(1)
                leases.push({ intentId, accountId, leaseExpiresAt })
              }),
          }),
          writerFence: {
            check: Effect.void,
            transaction: (effect) =>
              Effect.acquireUseRelease(
                Effect.sync(() => {
                  fenceDepth += 1
                }),
                () => effect,
                () =>
                  Effect.sync(() => {
                    fenceDepth -= 1
                  }),
              ),
          },
          currentUtcInstant: Effect.sync(() => {
            callCount += 1
            // Advance past lease expiry right at Step 4 pre-wire check (after TX 2 committed the lease).
            return leases.length > 0 ? afterLeaseExpiry : observedAt
          }),
        },
      ),
    )

    expect(finalAuthorizationFailureTag(exit)).toBe('ExecutionWindowExpired')
    expect(leases).toEqual([
      {
        intentId: fixture.intent.intentId,
        accountId: fixture.intent.accountId,
        leaseExpiresAt: afterLeaseExpiry,
      },
    ])
    expect(posts).toBe(0)
    expect(preWireFenceDepth).toBeUndefined()
    expect(fenceDepth).toBe(0)
    expect(callCount).toBeGreaterThanOrEqual(4)
  })
})

for (const delay of ['writer fence', 'broker read', 'restart'] as const) {
  test(`honors a persisted ten-second entry deadline after ${delay} with zero broker posts`, async () => {
    const fixture = finalLiveFixture()
    const expiresAt = '2026-07-28T08:00:10.000Z'
    const stored: StoredIntent = { ...fixture.stored, decision: { ...fixture.stored.decision, expiresAt } }
    const broker = stableBrokerRead()
    let posts = 0
    let brokerReads = 0
    const testDependencies: ExecutionProgramDependencies = {
      ...dependencies('entry-quote-expiry'),
      brokerRead: {
        ...broker,
        account: Effect.sync(() => {
          brokerReads += 1
        }).pipe(
          Effect.andThen(delay === 'broker read' ? TestClock.setTime(Date.parse(expiresAt)) : Effect.void),
          Effect.andThen(broker.account),
        ),
      },
      intentStore: {
        read: () => Effect.succeed(Option.some(stored)),
      } as unknown as ExecutionProgramDependencies['intentStore'],
      mutationStore: { authorizeSubmit: () => Effect.void } as unknown as ExecutionProgramDependencies['mutationStore'],
      writerFence: {
        check: Effect.void,
        transaction: (effect) =>
          (delay === 'writer fence' ? TestClock.setTime(Date.parse(expiresAt)) : Effect.void).pipe(
            Effect.andThen(effect),
          ),
      },
      persistedCapitalGrants: {
        read: () => Effect.die(new Error('expected locked grant read')),
        lockForSubmit: () => Effect.succeed(grantedCapitalAuthority(fixture.grant)),
      },
      currentUtcInstant: Clock.currentTimeMillis.pipe(Effect.map((instant) => new Date(instant).toISOString())),
    }
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(delay === 'restart' ? expiresAt : observedAt))
        return yield* authorizeFinalBrokerSubmit(
          fixture.authority,
          fixture.intent,
          Effect.sync(() => {
            posts += 1
          }),
          testDependencies,
        ).pipe(Effect.exit)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(finalAuthorizationFailureTag(exit)).toBe('ExpiredRiskDecision')
    expect(posts).toBe(0)
    expect(brokerReads).toBe(delay === 'restart' ? 0 : 1)
  })
}

test('final risk authorization uses the measured execution time after inference processing', async () => {
  const fixture = finalLiveFixture()
  const expiresAt = '2026-07-28T08:00:10.000Z'
  const stored: StoredIntent = { ...fixture.stored, decision: { ...fixture.stored.decision, expiresAt } }
  let posts = 0
  let measuredNow = observedAt
  const base = dependencies('measured-final-authorization')
  const testDependencies: ExecutionProgramDependencies = {
    ...base,
    intentStore: { ...base.intentStore, read: () => Effect.succeed(Option.some(stored)) },
    mutationStore: { ...base.mutationStore, authorizeSubmit: () => Effect.void },
    writerFence: {
      check: Effect.void,
      transaction: (effect) =>
        Effect.sync(() => {
          measuredNow = expiresAt
        }).pipe(Effect.andThen(effect)),
    },
    persistedCapitalGrants: {
      read: () => Effect.die('expected locked grant read'),
      lockForSubmit: () => Effect.succeed(grantedCapitalAuthority(fixture.grant)),
    },
    currentUtcInstant: Effect.sync(() => measuredNow),
    entrySubmitExpiresAt: '2026-07-28T08:01:00.000Z',
  }
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(observedAt))
      return yield* authorizeFinalBrokerSubmit(
        fixture.authority,
        fixture.intent,
        Effect.sync(() => {
          posts++
        }),
        testDependencies,
      ).pipe(Effect.exit)
    }).pipe(Effect.provide(TestClock.layer())),
  )
  expect(posts).toBe(0)
  expect(finalAuthorizationFailureTag(exit)).toBe('ExpiredRiskDecision')
})

for (const phase of [
  'writer fence',
  'grant lock',
  'broker refresh',
  'risk context',
  'clock synchronization',
  'clock unavailable',
  'unexpired',
] as const) {
  test(`measured replay time governs final submission after ${phase}`, async () => {
    const fixture = finalLiveFixture()
    const expiresAt = phase === 'clock synchronization' ? '2026-07-28T08:00:11.000Z' : '2026-07-28T08:00:10.000Z'
    const stored: StoredIntent = { ...fixture.stored, decision: { ...fixture.stored.decision, expiresAt } }
    const base = dependencies('measured-replay-final-authorization')
    let posts = 0
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const providerClock = yield* TestClock.make()
        const marketClock = yield* TestClock.make()
        const providerStart = Date.parse('2026-09-21T12:00:00.000Z')
        yield* providerClock.setTime(providerStart)
        yield* marketClock.setTime(Date.parse(observedAt))
        let clockUnavailable = false
        const delay = (at: typeof phase) => (phase === at ? providerClock.setTime(providerStart + 10_000) : Effect.void)
        const timing = yield* makeReplayInferenceTiming({
          budget: makeReplayInferenceBudget(1000),
          measureDatabaseTime: (operation) => operation,
          providerClock,
          providers: {
            jev: entryProviderFixture(
              { evaluate: () => Effect.die('final authorization must not call Jev') },
              chartProviderFixture,
            ),
          },
          advanceTo: (atMs) =>
            clockUnavailable
              ? Effect.fail(new ReplayBrokerFailure({ message: 'Timeline source unavailable' }))
              : marketClock
                  .setTime(atMs)
                  .pipe(Effect.andThen(phase === 'clock synchronization' ? providerClock.adjust(2000) : Effect.void)),
          advanceDeadlineTo: (atMs) => marketClock.setTime(atMs),
          excludedSourceMillis: Effect.succeed(0),
          retain: () => Effect.void,
        }).pipe(Effect.provideService(Clock.Clock, marketClock))
        const testDependencies: ExecutionProgramDependencies = {
          ...base,
          intentStore: { ...base.intentStore, read: () => Effect.succeed(Option.some(stored)) },
          mutationStore: { ...base.mutationStore, authorizeSubmit: () => Effect.void },
          writerFence: {
            check: Effect.void,
            transaction: (effect) =>
              Effect.sync(() => {
                clockUnavailable = phase === 'clock unavailable'
              }).pipe(Effect.andThen(delay('writer fence')), Effect.andThen(effect)),
          },
          persistedCapitalGrants: {
            read: () => Effect.die('expected locked grant read'),
            lockForSubmit: () => delay('grant lock').pipe(Effect.as(grantedCapitalAuthority(fixture.grant))),
          },
          brokerRead: {
            ...base.brokerRead,
            account: delay('broker refresh').pipe(Effect.andThen(base.brokerRead.account)),
          },
          readFinalExecutionRiskContext: (at) =>
            delay('risk context').pipe(Effect.andThen(base.readFinalExecutionRiskContext(at))),
          currentUtcInstant: timing.currentUtcInstant,
          entrySubmitExpiresAt: '2026-07-28T08:01:00.000Z',
        }
        const exit = yield* timing
          .run(
            authorizeFinalBrokerSubmit(
              fixture.authority,
              fixture.intent,
              Effect.sync(() => {
                posts += 1
              }),
              testDependencies,
            ),
          )
          .pipe(Effect.exit)
        return { exit, marketNow: yield* marketClock.currentTimeMillis }
      }).pipe(Effect.scoped),
    )
    if (phase === 'unexpired') {
      expect(Exit.isSuccess(result.exit)).toBe(true)
      expect(posts).toBe(1)
      expect(result.marketNow).toBe(Date.parse(observedAt))
    } else if (phase === 'clock unavailable') {
      expect(finalAuthorizationFailureTag(result.exit)).toBe('ReplayBrokerFailure')
      expect(posts).toBe(0)
    } else {
      expect(finalAuthorizationFailureTag(result.exit)).toBe('ExpiredRiskDecision')
      expect(posts).toBe(0)
      expect(result.marketNow).toBeGreaterThanOrEqual(Date.parse(expiresAt))
    }
  })
}

describe('execution with the native reconciliation cache', () => {
  const setup = () => {
    const fixture = finalLiveFixture()
    const cache = makeBrokerStateCache(accountId, authorityGenerationHash)
    const base = dependencies('native-cache')
    const deps: ExecutionProgramDependencies = {
      ...base,
      brokerStateCache: cache,
      intentStore: { ...base.intentStore, read: () => Effect.succeed(Option.some(fixture.stored)) },
      mutationStore: { ...base.mutationStore, authorizeSubmit: () => Effect.void },
      writerFence: { check: Effect.void, transaction: (effect) => effect },
      persistedCapitalGrants: {
        ...base.persistedCapitalGrants,
        lockForSubmit: () => Effect.succeed(grantedCapitalAuthority(fixture.grant)),
      },
    }
    return { fixture, cache, deps }
  }
  test.each(['rollback', 'defect', 'interruption'] as const)(
    'preserves compound TX 2 submit failure with %s before transmission',
    async (cleanup) => {
      const { fixture, cache, deps } = setup()
      await Effect.runPromise(cache.record(nativeBrokerStateFixture(cachedBrokerStateFixture(brokerAccount()))))
      const denied = invalidRequest({ operation: MutationOperation.Submit, message: 'injected submit denial' })
      const rollback = new WriterFenceError({
        operation: 'transaction',
        failure: 'unavailable',
        message: 'injected rollback failure',
      })
      const cleanupCause =
        cleanup === 'rollback'
          ? Cause.fail(rollback)
          : cleanup === 'defect'
            ? Cause.die(new Error('injected rollback defect'))
            : Cause.interrupt()
      let posts = 0
      const exit = await Effect.runPromiseExit(
        authorizeCachedFinalBrokerSubmit(
          fixture.authority,
          fixture.intent,
          Effect.sync(() => {
            posts += 1
          }),
          {
            ...deps,
            mutationStore: {
              ...deps.mutationStore,
              authorizeSubmit: () => Effect.fail(denied as unknown as MutationStoreError),
            },
            writerFence: {
              check: Effect.void,
              transaction: (effect) =>
                effect.pipe(Effect.catchCause((cause) => Effect.failCause(Cause.combine(cause, cleanupCause)))),
            },
          },
        ),
      )
      expect(posts).toBe(0)
      if (Exit.isSuccess(exit)) throw new Error('compound submit failure must propagate')
      expect(exit.cause.reasons).toHaveLength(2)
      expect(exit.cause.reasons[0]).toMatchObject({ _tag: 'Fail', error: denied })
      expect(exit.cause.reasons[1]).toEqual(cleanupCause.reasons[0])
    },
  )
  test.each([false, true])('checks the fee tier at the final transport clock: reset crossed %s', async (crossReset) => {
    const { fixture, cache, deps } = setup()
    const beforeReset = '2026-07-28T07:59:59.900Z'
    const account = brokerAccount({
      cryptoStatus: 'ACTIVE',
      cryptoFeeTier: 4,
      nonMarginableBuyingPowerMicros: '1000000000',
      observedAt: beforeReset,
    })
    await Effect.runPromise(cache.record(nativeBrokerStateFixture(cachedBrokerStateFixture(account))))
    const authority = Result.getOrThrow(
      makeExecutionAuthority({
        brokerIdentity: identity(BrokerEnvironment.Live),
        brokerAccess: BrokerAccess.Mutation,
        capitalAuthority: grantedCapitalAuthority(fixture.grant),
        strategy,
        observedAt: beforeReset,
      }),
    )
    const intent: Intent = {
      ...fixture.intent,
      symbol: 'BTC/USD',
      quantityAtoms: '1000000',
      limitPriceMicros: '80000000000',
      notionalLimitMicros: '80000000',
      timeInForce: TimeInForce.ImmediateOrCancel,
    }
    if (authority.brokerAccess !== BrokerAccess.Mutation) throw new Error('Expected mutation authority')
    const readAt = <A>(value: A): ReadResult<A> => ({ value, evidence: { ...readEvidence, observedAt: beforeReset } })
    let riskContextRead = false
    let snapshotClockRead = false
    let posts = 0
    const exit = await Effect.runPromiseExit(
      authorizeCachedFinalBrokerSubmit(
        authority,
        intent,
        Effect.sync(() => {
          posts += 1
        }),
        {
          ...deps,
          intentStore: { ...deps.intentStore, read: () => Effect.succeed(Option.some({ ...fixture.stored, intent })) },
          verifyBrokerStateVersion: (_version, _intentId, required) => {
            expect(required).toBe(true)
            return Effect.succeed(18)
          },
          brokerRead: submissionProjectionFixture({
            ...deps.brokerRead,
            account: Effect.succeed(readAt(account)),
            positions: Effect.succeed(readAt([])),
            orders: () => Effect.succeed(readAt([])),
            assetBySymbol: (symbol) => Effect.succeed(readAt(brokerAssetFixture(symbol, beforeReset))),
          }),
          readFinalExecutionRiskContext: (at) =>
            deps.readFinalExecutionRiskContext(at).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  riskContextRead = true
                }),
              ),
            ),
          currentUtcInstant: Effect.sync(() => {
            if (!riskContextRead) return beforeReset
            if (!snapshotClockRead) {
              snapshotClockRead = true
              return beforeReset
            }
            return crossReset ? observedAt : beforeReset
          }),
        },
      ),
    )
    expect(posts).toBe(crossReset ? 0 : 1)
    expect(Exit.isSuccess(exit)).toBe(!crossReset)
    if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain('exceeds the sealed entry estimate')
  })
  test.each(['empty', 'stale', 'changed-version'])(
    'denies %s cache before broker confirmation or transmission',
    async (scenario) => {
      const { fixture, cache, deps } = setup()
      let reads = 0
      let posts = 0
      if (scenario !== 'empty')
        await Effect.runPromise(cache.record(nativeBrokerStateFixture(cachedBrokerStateFixture(brokerAccount()))))
      const changed: ExecutionProgramDependencies = {
        ...deps,
        ...(scenario === 'stale' ? { riskPolicy: { ...riskPolicy, maxBrokerStateAgeMs: 1 } } : {}),
        currentUtcInstant: Effect.succeed(scenario === 'stale' ? '2026-07-28T08:00:01.000Z' : observedAt),
        verifyBrokerStateVersion: () =>
          scenario === 'changed-version' ? Effect.fail({ _tag: 'ChangedVersion' }) : Effect.succeed(null),
        brokerRead: {
          ...deps.brokerRead,
          positions: Effect.sync(() => {
            reads += 1
            return readResult([])
          }),
        },
      }
      // The stale bound is part of the intent's verified policy, so bind the updated policy hash too.
      const policyHash = Result.getOrThrow(canonicalHashV1Result(changed.riskPolicy))
      const intent = { ...fixture.intent, policyHash }
      const stored = { ...fixture.stored, intent, decision: { ...fixture.stored.decision, policyHash } }
      const exit = await Effect.runPromiseExit(
        authorizeCachedFinalBrokerSubmit(
          fixture.authority,
          intent,
          Effect.sync(() => {
            posts += 1
          }),
          { ...changed, intentStore: { ...changed.intentStore, read: () => Effect.succeed(Option.some(stored)) } },
        ),
      )
      expect(finalAuthorizationFailureTag(exit)).toBe(
        scenario === 'changed-version' ? 'ChangedVersion' : 'BrokerStateCacheUnavailable',
      )
      expect(reads).toBe(0)
      expect(posts).toBe(0)
    },
  )
  test.each(['cash', 'positions'])('rejects external %s drift from the reconciled cut', async (source) => {
    const { fixture, cache, deps } = setup()
    await Effect.runPromise(cache.record(nativeBrokerStateFixture(cachedBrokerStateFixture(brokerAccount()))))
    let posts = 0
    const exit = await Effect.runPromiseExit(
      authorizeCachedFinalBrokerSubmit(
        fixture.authority,
        fixture.intent,
        Effect.sync(() => {
          posts += 1
        }),
        {
          ...deps,
          brokerRead: stableBrokerRead(
            source === 'positions' ? [brokerPosition()] : [],
            brokerAccount(source === 'cash' ? { cashMicros: '900000000' } : {}),
          ),
        },
      ),
    )
    expect(finalAuthorizationFailureTag(exit)).toBe(
      source === 'cash' ? 'BrokerAccountSnapshotChanged' : 'BrokerPositionSnapshotChanged',
    )
    expect(posts).toBe(0)
    expect(Exit.isFailure(await Effect.runPromiseExit(cache.take(observedAt, 1000)))).toBe(true)
  })
  test('a disconnect after exact reconciliation cannot reach the submit adapter', async () => {
    const { fixture, cache, deps } = setup()
    await Effect.runPromise(cache.record(nativeBrokerStateFixture(cachedBrokerStateFixture(brokerAccount()))))
    const disconnected = new BrokerReadError({
      operation: 'asset-by-symbol',
      kind: BrokerReadErrorKind.Transport,
      retryable: true,
      message: 'broker disconnected after reconciliation',
    })
    let posts = 0
    const disconnectedAssetBySymbol = () => Effect.fail(disconnected)
    const exit = await Effect.runPromiseExit(
      authorizeCachedFinalBrokerSubmit(
        fixture.authority,
        fixture.intent,
        Effect.sync(() => {
          posts += 1
        }),
        {
          ...deps,
          brokerRead: {
            ...deps.brokerRead,
            assetBySymbol: disconnectedAssetBySymbol,
            ...(deps.brokerRead.projection === undefined
              ? {}
              : {
                  projection: {
                    ...deps.brokerRead.projection,
                    fresh: {
                      ...deps.brokerRead.projection.fresh,
                      assetBySymbol: disconnectedAssetBySymbol,
                    },
                  },
                }),
          },
        },
      ),
    )
    expect(finalAuthorizationFailureTag(exit)).toBe('BrokerReadError')
    expect(posts).toBe(0)
    expect(Exit.isFailure(await Effect.runPromiseExit(cache.take(observedAt, 1_000)))).toBe(true)
  })
  test('normal final submission never calls the direct broker reader', async () => {
    const { fixture, cache, deps } = setup()
    await Effect.runPromise(cache.record(nativeBrokerStateFixture(cachedBrokerStateFixture(brokerAccount()))))
    let directReads = 0
    const direct = stableBrokerRead([], brokerAccount())
    const read = {
      ...direct,
      projection: {
        fresh: {
          ...direct,
          account: Effect.sync(() => {
            directReads += 1
          }).pipe(Effect.andThen(direct.account)),
          positions: Effect.sync(() => {
            directReads += 1
          }).pipe(Effect.andThen(direct.positions)),
          orders: (query: Parameters<typeof direct.orders>[0]) =>
            Effect.sync(() => {
              directReads += 1
            }).pipe(Effect.andThen(direct.orders(query))),
        },
        invalidate: Effect.void,
        withMutation: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
        reconciliationSnapshot: Effect.die('not used by this final confirmation fixture'),
        submissionSnapshot: () =>
          Effect.succeed({
            account: readResult(brokerAccount()),
            positions: readResult([]),
            openOrders: readResult([]),
          }),
      },
    }
    await Effect.runPromise(
      authorizeCachedFinalBrokerSubmit(fixture.authority, fixture.intent, Effect.void, { ...deps, brokerRead: read }),
    )
    expect(directReads).toBe(0)
  })
  test('interrupting confirmation cancels the broker read and keeps the reservation consumed', async () => {
    const { fixture, cache, deps } = setup()
    await Effect.runPromise(cache.record(nativeBrokerStateFixture(cachedBrokerStateFixture(brokerAccount()))))
    let cancelled = false
    let posts = 0
    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        const attempt = yield* authorizeCachedFinalBrokerSubmit(
          fixture.authority,
          fixture.intent,
          Effect.sync(() => {
            posts += 1
          }),
          {
            ...deps,
            brokerRead: {
              ...deps.brokerRead,
              projection: {
                ...submissionProjectionFixture(deps.brokerRead).projection!,
                submissionSnapshot: () =>
                  Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.ensuring(
                      Effect.sync(() => {
                        cancelled = true
                      }),
                    ),
                  ),
              },
            },
          },
        ).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(started)
        yield* Fiber.interrupt(attempt)
        expect(Exit.isFailure(yield* cache.take(observedAt, 1000).pipe(Effect.exit))).toBe(true)
      }).pipe(Effect.scoped),
    )
    expect(cancelled).toBe(true)
    expect(posts).toBe(0)
  })
  test('runs broker confirmation and POST outside WriterFence while keeping risk context and lease acquisition inside TX 2', async () => {
    const { fixture, cache, deps } = setup()
    await Effect.runPromise(cache.record(nativeBrokerStateFixture(cachedBrokerStateFixture(brokerAccount()))))
    let posts = 0
    let fenceHeld = false
    const observedFenceState: Array<readonly [string, boolean]> = []
    await Effect.runPromise(
      Effect.gen(function* () {
        const baseProjection = submissionProjectionFixture(deps.brokerRead).projection!
        const exit = yield* authorizeCachedFinalBrokerSubmit(
          fixture.authority,
          fixture.intent,
          Effect.sync(() => {
            observedFenceState.push(['transmit', fenceHeld])
            posts += 1
          }),
          {
            ...deps,
            writerFence: {
              check: Effect.void,
              transaction: (effect) =>
                Effect.acquireUseRelease(
                  Effect.sync(() => {
                    fenceHeld = true
                  }),
                  () => effect,
                  () =>
                    Effect.sync(() => {
                      fenceHeld = false
                    }),
                ),
            },
            brokerRead: {
              ...deps.brokerRead,
              projection: {
                ...baseProjection,
                fresh: {
                  ...baseProjection.fresh,
                  assetBySymbol: (symbol, purpose) =>
                    Effect.sync(() => {
                      observedFenceState.push(['assetBySymbol', fenceHeld])
                    }).pipe(Effect.andThen(baseProjection.fresh.assetBySymbol(symbol, purpose))),
                },
              },
            },
            readFinalExecutionRiskContext: (at, committedIntentId) =>
              Effect.sync(() => {
                observedFenceState.push(['readFinalExecutionRiskContext', fenceHeld])
              }).pipe(Effect.andThen(deps.readFinalExecutionRiskContext(at, committedIntentId))),
            mutationStore: {
              ...deps.mutationStore,
              authorizeSubmit: () =>
                Effect.sync(() => {
                  observedFenceState.push(['authorizeSubmit', fenceHeld])
                }),
              acquireSubmitLease: () =>
                Effect.sync(() => {
                  observedFenceState.push(['acquireSubmitLease', fenceHeld])
                }),
            },
          },
        ).pipe(Effect.timeout('2 seconds'), Effect.exit)
        expect(Exit.isSuccess(exit)).toBe(true)
      }),
    )
    expect(posts).toBe(1)
    expect(observedFenceState).toEqual([
      ['assetBySymbol', false],
      ['authorizeSubmit', true],
      ['readFinalExecutionRiskContext', true],
      ['acquireSubmitLease', true],
      ['transmit', false],
    ])
  })
  test('runs fresh ExecutionAuthorization asset lookup outside WriterFence and keeps protection-close DB reads, disconnect and stale rejection intact', async () => {
    const sandboxIdentity = identity(BrokerEnvironment.Sandbox)
    const grant = liveGrantFixture(sandboxIdentity)
    const granted = grantedCapitalAuthority(grant)
    const authority = mutationAuthorityFixture(sandboxIdentity, granted)
    const riskDecisionId = '6'.repeat(64)
    const intent: Intent = {
      ...approvedIntentFixture({
        intentId: '5'.repeat(64),
        riskDecisionId,
        cycleId: '7'.repeat(64),
        decisionHash: '8'.repeat(64),
        clientOrderId: 'protection-close-client-1',
      }),
      side: OrderSide.Sell,
    }
    const stored: StoredIntent = {
      intent,
      decision: approvalFixture(intent, { decisionId: riskDecisionId, inputHash: '9'.repeat(64) }),
      stateVersion: 2,
      updatedAt: '2026-07-28T07:59:00.001Z',
    }
    const proofId = 'a'.repeat(64)
    const strictRead = <A>(value: A) => ({
      value,
      evidence: {
        requestId: 'runtime-program-test',
        status: 200,
        contentHash: '4'.repeat(64),
        observedAt,
      },
    })
    const proof = {
      _tag: 'VerifiedProtectionRelease' as const,
      command: {
        intentId: 'b'.repeat(64),
        accountId,
        brokerOrderId: 'bracket-stop-1',
        requestedAt: '2026-07-28T07:59:50.000Z',
      },
      acceptedAt: '2026-07-28T07:59:50.100Z',
      checkedAt: observedAt,
      root: strictRead({
        accountId,
        assetId: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
        assetClass: AssetClass.UsEquity,
        brokerOrderId: 'bracket-parent-1',
        clientOrderId: 'bracket-parent-client',
        symbol: 'AMD',
        side: BrokerOrderSide.Buy,
        orderType: BrokerOrderType.Limit,
        orderClass: OrderClass.Bracket,
        timeInForce: BrokerTimeInForce.Day,
        extendedHours: false,
        quantityAtoms: '1000000000',
        filledQuantityAtoms: '1000000000',
        status: BrokerOrderStatus.Filled,
        createdAt: '2026-07-28T07:55:00.000Z',
        updatedAt: '2026-07-28T07:55:01.000Z',
        observedAt,
      }),
      account: strictRead(brokerAccount()),
      positions: strictRead([brokerPosition()]),
      openOrders: strictRead([] as readonly Order[]),
    } satisfies typeof VerifiedProtectionReleaseSchema.Type
    const baseDeps: ExecutionProgramDependencies = {
      ...dependencies('protection-close-parallel'),
      brokerRead: stableBrokerRead([brokerPosition()], brokerAccount()),
      intentStore: intentStoreFixture({ read: () => Effect.succeed(Option.some(stored)) }),
      mutationStore: mutationStoreFixture({ authorizeSubmit: () => Effect.void }),
      writerFence: { check: Effect.void, transaction: (effect) => effect },
      persistedCapitalGrants: {
        lockForSubmit: () => Effect.succeed(granted),
        read: () => Effect.succeed(granted),
      },
      readProtectionSubmit: () => Effect.succeed(proof),
    }
    const baseProjection = submissionProjectionFixture(baseDeps.brokerRead).projection!

    // 1. Fresh ExecutionAuthorization asset lookup runs unlocked BEFORE TX 2 DB reads and transmit runs unlocked AFTER TX 2.
    let posts = 0
    let fenceHeld = false
    const seenPurposes: (AssetReadPurpose | undefined)[] = []
    const fenceTrace: Array<readonly [string, boolean]> = []
    await Effect.runPromise(
      Effect.gen(function* () {
        const exit = yield* authorizeCachedFinalBrokerSubmit(
          authority,
          intent,
          Effect.sync(() => {
            fenceTrace.push(['transmit', fenceHeld])
            posts += 1
          }),
          {
            ...baseDeps,
            writerFence: {
              check: Effect.void,
              transaction: (effect) =>
                Effect.acquireUseRelease(
                  Effect.sync(() => {
                    fenceHeld = true
                  }),
                  () => effect,
                  () =>
                    Effect.sync(() => {
                      fenceHeld = false
                    }),
                ),
            },
            brokerRead: {
              ...baseDeps.brokerRead,
              assetBySymbol: () => Effect.die(new Error('must use projection.fresh.assetBySymbol')),
              projection: {
                ...baseProjection,
                fresh: {
                  ...baseProjection.fresh,
                  assetBySymbol: (symbol, purpose) => {
                    seenPurposes.push(purpose)
                    fenceTrace.push(['assetBySymbol', fenceHeld])
                    return baseProjection.fresh.assetBySymbol(symbol, purpose)
                  },
                },
              },
            },
            readFinalExecutionRiskContext: (at, committedIntentId) =>
              Effect.sync(() => {
                fenceTrace.push(['readFinalExecutionRiskContext', fenceHeld])
              }).pipe(Effect.andThen(baseDeps.readFinalExecutionRiskContext(at, committedIntentId))),
            readProtectionSubmit: () =>
              Effect.sync(() => {
                fenceTrace.push(['readProtectionSubmit', fenceHeld])
                return proof
              }),
          },
          proofId,
          true,
        ).pipe(Effect.timeout('2 seconds'), Effect.exit)
        expect(Exit.isSuccess(exit)).toBe(true)
      }),
    )
    expect(posts).toBe(1)
    expect(seenPurposes).toEqual([AssetReadPurpose.ExecutionAuthorization])
    expect(fenceTrace).toEqual([
      ['assetBySymbol', false],
      ['readFinalExecutionRiskContext', true],
      ['readProtectionSubmit', true],
      ['transmit', false],
    ])

    // 2. Broker disconnect on fresh assetBySymbol still rejects before transmit.
    const disconnected = new BrokerReadError({
      operation: 'asset-by-symbol',
      kind: BrokerReadErrorKind.Transport,
      retryable: true,
      message: 'broker disconnected during protection close authorization',
    })
    let disconnectedPosts = 0
    const disconnectedExit = await Effect.runPromiseExit(
      authorizeCachedFinalBrokerSubmit(
        authority,
        intent,
        Effect.sync(() => {
          disconnectedPosts += 1
        }),
        {
          ...baseDeps,
          brokerRead: {
            ...baseDeps.brokerRead,
            projection: {
              ...baseProjection,
              fresh: {
                ...baseProjection.fresh,
                assetBySymbol: () => Effect.fail(disconnected),
              },
            },
          },
        },
        proofId,
        true,
      ),
    )
    expect(finalAuthorizationFailureTag(disconnectedExit)).toBe('BrokerReadError')
    expect(disconnectedPosts).toBe(0)

    // 3. readProtectionSubmit runs AFTER fresh assetBySymbol finishes so late fills arriving during the
    //    asset HTTP roundtrip still reject with BrokerStateStale before transmit.
    let stalePosts = 0
    const order: string[] = []
    const staleExit = await Effect.runPromiseExit(
      authorizeCachedFinalBrokerSubmit(
        authority,
        intent,
        Effect.sync(() => {
          stalePosts += 1
        }),
        {
          ...baseDeps,
          brokerRead: {
            ...baseDeps.brokerRead,
            projection: {
              ...baseProjection,
              fresh: {
                ...baseProjection.fresh,
                assetBySymbol: (symbol, purpose) =>
                  baseProjection.fresh.assetBySymbol(symbol, purpose).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        order.push('assetBySymbol:done')
                      }),
                    ),
                  ),
              },
            },
          },
          readProtectionSubmit: () =>
            Effect.sync(() => {
              order.push('readProtectionSubmit')
              return undefined
            }),
        },
        proofId,
        true,
      ),
    )
    expect(finalAuthorizationFailureTag(staleExit)).toBe('BrokerStateStale')
    expect(order).toEqual(['assetBySymbol:done', 'readProtectionSubmit'])
    expect(stalePosts).toBe(0)
  })

  test('derives >= 65s submit lease from 60s operationTimeoutMs, rejects leases <= operationTimeoutMs, and compares pre-wire lease expiry numerically', async () => {
    const sandboxIdentity = identity(BrokerEnvironment.Sandbox)
    const grant = liveGrantFixture(sandboxIdentity)
    const granted = grantedCapitalAuthority(grant)
    const authority = mutationAuthorityFixture(sandboxIdentity, granted)
    const base = dependencies('submit-lease-timeout')
    const grantStore = {
      lockForSubmit: () => Effect.succeed(granted),
      read: () => Effect.succeed(granted),
    }

    // 1. Rejects explicit submitLeaseDurationMs <= operationTimeoutMs at construction.
    const invalidEqual = makeExecutionProgram(authority, {
      ...base,
      operationTimeoutMs: 60_000,
      submitLeaseDurationMs: 60_000,
    })
    expect(Result.isFailure(invalidEqual)).toBe(true)
    if (Result.isFailure(invalidEqual)) {
      expect(invalidEqual.failure).toMatchObject({
        _tag: 'InvalidSubmitLeaseConfiguration',
        operationTimeoutMs: 60_000,
        submitLeaseDurationMs: 60_000,
      })
    }
    const invalidShorter = makeExecutionProgram(authority, {
      ...base,
      operationTimeoutMs: 60_000,
      submitLeaseDurationMs: 35_000,
    })
    expect(Result.isFailure(invalidShorter)).toBe(true)

    // 2. Derives 65s lease (>= operationTimeoutMs + 5s) from operationTimeoutMs: 60_000 across TX 1 and TX 2.
    const acquiredLeases: string[] = []
    const intent = approvedIntentFixture({
      intentId: '4'.repeat(64),
      riskDecisionId: '5'.repeat(64),
      cycleId: '6'.repeat(64),
      decisionHash: '7'.repeat(64),
      clientOrderId: 'lease-timeout-client-1',
    })
    const stored: StoredIntent = {
      intent,
      decision: approvalFixture(intent, { decisionId: '5'.repeat(64), inputHash: '8'.repeat(64) }),
      stateVersion: 2,
      updatedAt: '2026-07-28T07:59:00.001Z',
    }
    const program = Result.getOrThrow(
      makeExecutionProgram(authority, {
        ...base,
        operationTimeoutMs: 60_000,
        brokerRead: stableBrokerRead([], brokerAccount()),
        intentStore: intentStoreFixture({ read: () => Effect.succeed(Option.some(stored)) }),
        persistedCapitalGrants: grantStore,
        mutationStore: mutationStoreFixture({ authorizeSubmit: () => Effect.void }),
        writerFence: { check: Effect.void, transaction: (effect) => effect },
        currentUtcInstant: Effect.succeed(observedAt),
      }),
    )
    expect(program._tag).toBe('ExecutionProgram')

    const tx2Exit = await Effect.runPromiseExit(
      authorizeCachedFinalBrokerSubmit(
        authority,
        intent,
        Effect.void,
        {
          ...base,
          operationTimeoutMs: 60_000,
          brokerRead: stableBrokerRead([], brokerAccount()),
          intentStore: intentStoreFixture({ read: () => Effect.succeed(Option.some(stored)) }),
          persistedCapitalGrants: grantStore,
          mutationStore: mutationStoreFixture({
            authorizeSubmit: () => Effect.void,
            acquireSubmitLease: (_id, _acct, leaseExpiresAt) =>
              Effect.sync(() => {
                acquiredLeases.push(leaseExpiresAt)
              }),
          }),
          writerFence: { check: Effect.void, transaction: (effect) => effect },
          currentUtcInstant: Effect.succeed(observedAt),
        },
        undefined,
        false,
      ),
    )
    expect(Exit.isSuccess(tx2Exit)).toBe(true)
    expect(acquiredLeases).toHaveLength(1)
    expect(Date.parse(acquiredLeases[0]!) - Date.parse(observedAt)).toBe(65_000)

    // 3. Pre-wire lease expiry check compares numeric epoch millis rather than lexical ISO strings
    //    ('...00.000+00:00' is lexically < '...00.000Z' despite representing an equal/later instant).
    let clockCall = 0
    const leaseDurationMs = 1_000
    const numericClock = Effect.sync(() => {
      clockCall += 1
      // Step 4 pre-wire check happens after preflightAt, grant check, validateFinalSubmitTime,
      // readFinalExecutionRiskContext, snapshot observedAt, and transmitAt; return the exact
      // lease expiry instant formatted with '+00:00' (which sorts lexically BEFORE 'Z').
      if (clockCall >= 7) {
        return new Date(Date.parse(observedAt) + leaseDurationMs).toISOString().replace('Z', '+00:00')
      }
      return observedAt
    })
    let transmitted = 0
    const expiredPreWireExit = await Effect.runPromiseExit(
      authorizeCachedFinalBrokerSubmit(
        authority,
        intent,
        Effect.sync(() => {
          transmitted += 1
        }),
        {
          ...base,
          submitLeaseDurationMs: leaseDurationMs,
          brokerRead: stableBrokerRead([], brokerAccount()),
          intentStore: intentStoreFixture({ read: () => Effect.succeed(Option.some(stored)) }),
          persistedCapitalGrants: grantStore,
          mutationStore: mutationStoreFixture({ authorizeSubmit: () => Effect.void }),
          writerFence: { check: Effect.void, transaction: (effect) => effect },
          currentUtcInstant: numericClock,
        },
        undefined,
        false,
      ),
    )
    expect(finalAuthorizationFailureTag(expiredPreWireExit)).toBe('ExecutionWindowExpired')
    expect(transmitted).toBe(0)

    // 4. Pre-wire guard requires remaining lease time > operationTimeoutMs:
    //    with a 35s lease and 30s operationTimeoutMs, a 6s delay after TX 2 leaves 29s <= 30s
    //    and fails closed before transmit, while a 1s delay leaves 34s > 30s and dispatches cleanly.
    const runPreWireDelay = async (delayAfterTx2Ms: number) => {
      let calls = 0
      let dispatches = 0
      const delayedClock = Effect.sync(() => {
        calls += 1
        return calls >= 7 ? new Date(Date.parse(observedAt) + delayAfterTx2Ms).toISOString() : observedAt
      })
      const exit = await Effect.runPromiseExit(
        authorizeCachedFinalBrokerSubmit(
          authority,
          intent,
          Effect.sync(() => {
            dispatches += 1
          }),
          {
            ...base,
            operationTimeoutMs: 30_000,
            brokerRead: stableBrokerRead([], brokerAccount()),
            intentStore: intentStoreFixture({ read: () => Effect.succeed(Option.some(stored)) }),
            persistedCapitalGrants: grantStore,
            mutationStore: mutationStoreFixture({ authorizeSubmit: () => Effect.void }),
            writerFence: { check: Effect.void, transaction: (effect) => effect },
            currentUtcInstant: delayedClock,
          },
          undefined,
          false,
        ),
      )
      return { exit, dispatches }
    }

    const sixSecondDelay = await runPreWireDelay(6_000)
    expect(finalAuthorizationFailureTag(sixSecondDelay.exit)).toBe('ExecutionWindowExpired')
    expect(sixSecondDelay.dispatches).toBe(0)

    const oneSecondDelay = await runPreWireDelay(1_000)
    expect(Exit.isSuccess(oneSecondDelay.exit)).toBe(true)
    expect(oneSecondDelay.dispatches).toBe(1)
  })
})
