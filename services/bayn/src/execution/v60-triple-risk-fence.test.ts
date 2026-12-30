import { describe, expect, test } from 'bun:test'
import { Cause, Effect, Exit, Option, Result } from 'effect'
import { fixedCapitalPricing } from '../testing/execution-capital.test-support'

import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type Account,
  type BrokerReadShape,
  type Order,
  type Position,
  type ReadEvidence,
} from '../broker/alpaca/model'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity, type BrokerIdentity } from '../broker/identity'
import { defaultBaynFeatureFlags } from '../feature-flags'
import { canonicalHashV1Result } from '../hash'
import { decideJevEntry } from '../jev/decision'
import { candidateJevProtocolV60Document } from '../jev/protocol'
import { compileJevEntry } from '../jev/runtime'
import { committedTripleRisk } from '../jev/xenon-capital'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  makeScaleFixture,
  TRIPLE_RISK_FLAGS,
  type HeldPositionSpec,
} from '../jev/xenon-risk.test-support'
import { v56PortfolioRiskPolicy, v60PortfolioRiskPolicy } from '../jev/v47-equity-policy'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { BrokerMode, evaluate, type State as RiskState } from '../risk'
import { withProviderSessions } from '../testing/market-calendar-fixture'
import {
  BrokerAccess,
  CapitalAuthorityKind,
  grantedCapitalAuthority,
  makeCapitalGrantRecord,
  makeExecutionAuthority,
  noCapitalAuthority,
  type ExecutionCapitalLimits,
  type ExecutionStrategyIdentity,
} from './authority'
import { brokerAssetFixture, cachedBrokerStateFixture, submissionProjectionFixture } from './broker-state-cache.fixture'
import {
  AccountStatus as ContractAccountStatus,
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderType,
  ReconciliationStatus,
  RiskOutcome,
  TimeInForce,
  intentPlanSchemaVersion,
  isBracketProtection,
  type Intent,
  type RiskDecision,
} from './contracts'
import { makeExecutionIntentFromDecodedPlan, type StoredIntent } from './intents/domain'
import {
  validateExecutionBrokerSubmitSnapshot,
  validateExecutionCapitalLimits,
  type ExecutionCapitalLimitContext,
} from './mutation-authority'
import type { VerifiedProtectionReleaseSchema } from './protection-release'
import { makeV7PaperExecutionRiskPolicy, makeV8PaperExecutionRiskPolicy } from './risk-policy'
import { resolvePreparedExecutionAuthority, resolvePreparedExecutionPolicy } from './runtime-authority'
import { SubmissionDenialReason, submissionDenialReason } from './submission-denial'
import { authorizeFinalBrokerSubmit, makeExecutionProgram, type ExecutionProgramDependencies } from './runtime-program'

const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const authorityGenerationHash = '1'.repeat(64)
const cycleId = 'b'.repeat(64)
const decisionHash = 'c'.repeat(64)
const activeAt = '2026-12-29T17:20:00.000Z'
const readEvidence = {
  requestId: 'v60-triple-risk-fence-test',
  status: 200,
  contentHash: '4'.repeat(64),
  observedAt: activeAt,
} satisfies ReadEvidence
const readResult = <A>(value: A) => ({ value, evidence: readEvidence })

const v8Policy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, candidateJevProtocolV60Document.universe))
const v7Policy = Result.getOrThrow(
  makeV7PaperExecutionRiskPolicy(accountId, ['AAPL', 'AMD', 'META', 'MU', 'NVDA', 'QQQ']),
)
const v8PolicyHash = Result.getOrThrow(canonicalHashV1Result(v8Policy))
const v7PolicyHash = Result.getOrThrow(canonicalHashV1Result(v7Policy))

const v8Limits: ExecutionCapitalLimits = {
  maxGrossNotionalMicros: v8Policy.maxGrossExposureMicros,
  maxOrderNotionalMicros: v8Policy.maxOrderNotionalMicros,
  maxPositionNotionalMicros: v8Policy.maxSymbolExposureMicros,
  maxDailyLossMicros: v8Policy.maxDailyLossMicros,
  maxOpenOrders: 10,
}

const makeStrategy = (parameterSchemaVersion = 'bayn.jev.protocol.v60'): ExecutionStrategyIdentity => ({
  name: 'jev',
  behaviorHash: '2'.repeat(64),
  parameterHash: '3'.repeat(64),
  parameterSchemaVersion,
})

const makeBrokerIdentityFor = (
  environment: BrokerEnvironment = BrokerEnvironment.Sandbox,
  id = accountId,
): BrokerIdentity =>
  Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment,
      accountId: id,
    }),
  )

const makeGrantRecord = (
  brokerIdentity: BrokerIdentity,
  strategy: ExecutionStrategyIdentity,
  limits: ExecutionCapitalLimits,
) =>
  Result.getOrThrow(
    makeCapitalGrantRecord({
      schemaVersion: 'bayn.capital-grant.v2',
      brokerIdentity,
      authorityGenerationHash,
      strategy,
      limits,
      validFrom: '2026-12-29T14:00:00.000Z',
      validUntil: '2026-12-29T21:00:00.000Z',
      issuedAt: '2026-12-29T13:00:00.000Z',
      issuedBy: 'operator:test',
    }),
  )

const makeAuthority = (
  environment: BrokerEnvironment = BrokerEnvironment.Sandbox,
  parameterSchemaVersion = 'bayn.jev.protocol.v60',
  limits: ExecutionCapitalLimits = v8Limits,
  withGrant = false,
) => {
  const strategy = makeStrategy(parameterSchemaVersion)
  const brokerIdentity = makeBrokerIdentityFor(environment)
  const capitalAuthority = withGrant
    ? grantedCapitalAuthority(makeGrantRecord(brokerIdentity, strategy, limits))
    : grantedCapitalAuthority(authorityGenerationHash)
  const authority = Result.getOrThrow(
    makeExecutionAuthority({
      brokerIdentity,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority,
      strategy,
      observedAt: activeAt,
    }),
  )
  if (authority.brokerAccess !== BrokerAccess.Mutation) throw new Error('expected mutation authority')
  return authority
}

const defaultSandboxAuth = makeAuthority()

const makeAccount = (overrides: Partial<Account> = {}): Account => ({
  cryptoStatus: null,
  cryptoFeeTier: null,
  cashReportingQuantumMicros: '1' as const,
  nonMarginableBuyingPowerMicros: '400000000000',
  shortingEnabled: true,
  id: accountId,
  status: AccountStatus.Active,
  currency: 'USD',
  cashMicros: '100000000000',
  equityMicros: '100000000000', // $100,000
  lastEquityMicros: '100000000000',
  buyingPowerMicros: '400000000000',
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  observedAt: activeAt,
  ...overrides,
})

const makePosition = (overrides: Partial<Position> = {}): Position => ({
  accountId,
  assetId: 'asset-id-1',
  symbol: 'NVDA',
  exchange: AssetExchange.Nasdaq,
  assetClass: AssetClass.UsEquity,
  side: PositionSide.Long,
  quantityAtoms: '1000000000000', // 1000 shares
  averageEntryPriceMicros: '100000000',
  costBasisMicros: '100000000000',
  marketPriceMicros: '100000000',
  marketValueMicros: '100000000000',
  unrealizedPnlMicros: '0',
  observedAt: activeAt,
  ...overrides,
})

const makeOrder = (overrides: Partial<Order> = {}): Order => ({
  accountId,
  brokerOrderId: 'order-1',
  clientOrderId: 'client-order-1',
  createdAt: activeAt,
  submittedAt: activeAt,
  assetId: 'asset-id-1',
  symbol: 'AMD',
  assetClass: AssetClass.UsEquity,
  quantityAtoms: '1000000000000',
  filledQuantityAtoms: '0',
  orderClass: OrderClass.Simple,
  orderType: BrokerOrderType.Limit,
  side: BrokerOrderSide.Buy,
  timeInForce: BrokerTimeInForce.Day,
  status: OrderStatus.New,
  extendedHours: false,
  limitPriceMicros: '100000000',
  observedAt: activeAt,
  ...overrides,
})

const makeBracketIntent = (
  overrides: Omit<Partial<Intent>, 'protection'> & { readonly protection?: Intent['protection'] | undefined } = {},
): Intent => {
  const { protection, ...rest } = overrides
  const base: Intent = {
    schemaVersion: 'bayn.execution-intent.v5',
    intentId: 'a'.repeat(64),
    authorityGenerationHash,
    riskDecisionId: '6'.repeat(64),
    strategyName: 'jev',
    cycleId,
    decisionHash,
    policyHash: v8PolicyHash,
    accountId,
    clientOrderId: 'v60-intent-1',
    symbol: 'MU',
    side: OrderSide.Buy,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: '1000000000000',
    limitPriceMicros: '100000000',
    notionalLimitMicros: '100000000000',
    state: IntentState.Approved,
    createdAt: activeAt,
    protection: {
      _tag: 'Bracket',
      profitLimitPriceMicros: '115000000',
      stopPriceMicros: '99500000',
      stopLimitPriceMicros: '99000000',
    },
    ...rest,
  }
  if ('protection' in overrides) {
    if (protection === undefined) {
      const { protection: _omitted, ...unprotected } = base
      return unprotected
    }
    return { ...base, protection }
  }
  return base
}

const makeSingleShareBracket = (
  priceMicros: bigint | string,
  profitLimitPriceMicros: string,
  stopPriceMicros: string,
  stopLimitPriceMicros: string,
): Intent => {
  const micros = typeof priceMicros === 'bigint' ? priceMicros.toString() : priceMicros
  return makeBracketIntent({
    quantityAtoms: '1000000000',
    limitPriceMicros: micros,
    notionalLimitMicros: micros,
    protection: { _tag: 'Bracket', profitLimitPriceMicros, stopPriceMicros, stopLimitPriceMicros },
  })
}

type ContextOverrides = Omit<
  Partial<ExecutionCapitalLimitContext>,
  'riskPolicySchemaVersion' | 'committedXenonTripleRisk'
> & {
  readonly riskPolicySchemaVersion?: ExecutionCapitalLimitContext['riskPolicySchemaVersion'] | undefined
  readonly committedXenonTripleRisk?: boolean | undefined
}

const baseContext = (overrides: ContextOverrides = {}): ExecutionCapitalLimitContext => {
  const { riskPolicySchemaVersion, committedXenonTripleRisk, ...rest } = overrides
  const base: ExecutionCapitalLimitContext = {
    closeOnly: false,
    maxBrokerStateAgeMs: 300_000,
    maxNetExposureMicros: v8Policy.maxNetExposureMicros,
    currentDailyTradedNotionalMicros: '0',
    maxDailyTradedNotionalMicros: null,
    dayStartEquityMicros: '100000000000',
    peakEquityMicros: '100000000000',
    sessionDrawdown: { highWaterEquityMicros: '100000000000', priorDenial: false, maxDrawdownBpsFloor: 0 },
    maxDrawdownMicros: v8Policy.maxDrawdownMicros,
    ...rest,
  }
  const effectivePolicy =
    'riskPolicySchemaVersion' in overrides ? riskPolicySchemaVersion : 'bayn.execution-risk-policy.v8'
  const effectiveTripleRisk = 'committedXenonTripleRisk' in overrides ? committedXenonTripleRisk : true
  return {
    ...base,
    ...(effectivePolicy === undefined ? {} : { riskPolicySchemaVersion: effectivePolicy }),
    ...(effectiveTripleRisk === undefined ? {} : { committedXenonTripleRisk: effectiveTripleRisk }),
  }
}

interface HeldBracketPair {
  readonly position: Position
  readonly openOrders: Order[]
  readonly notionals: [string, bigint][]
}

const makeHeldBracketPair = (input: {
  readonly symbol: string
  readonly shares: bigint
  readonly marketPriceMicros?: bigint
  readonly stopLimitMicros?: bigint
  readonly profitLimitMicros?: bigint
  readonly short?: boolean
  readonly parentId?: string
}): HeldBracketPair => {
  const marketPriceMicros = input.marketPriceMicros ?? 100_000_000n
  const stopLimitMicros = input.stopLimitMicros ?? 99_500_000n
  const profitLimitMicros = input.profitLimitMicros ?? 115_000_000n
  const parentId = input.parentId ?? `${input.symbol.toLowerCase()}-parent`
  const stopId = `${input.symbol.toLowerCase()}-stop`
  const tpId = `${input.symbol.toLowerCase()}-tp`
  const qtyAtoms = input.shares * 1_000_000_000n
  const marketValue = input.shares * marketPriceMicros
  const exitSide = input.short ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
  const stopTrigger = input.short ? stopLimitMicros - 100_000n : stopLimitMicros + 100_000n
  return {
    position: makePosition({
      symbol: input.symbol,
      side: input.short ? PositionSide.Short : PositionSide.Long,
      quantityAtoms: (input.short ? -qtyAtoms : qtyAtoms).toString(),
      averageEntryPriceMicros: marketPriceMicros.toString(),
      costBasisMicros: (input.short ? -marketValue : marketValue).toString(),
      marketPriceMicros: marketPriceMicros.toString(),
      marketValueMicros: (input.short ? -marketValue : marketValue).toString(),
    }),
    openOrders: [
      makeOrder({
        brokerOrderId: stopId,
        parentBrokerOrderId: parentId,
        clientOrderId: `${stopId}-c`,
        symbol: input.symbol,
        side: exitSide,
        orderClass: OrderClass.Bracket,
        orderType: BrokerOrderType.StopLimit,
        status: OrderStatus.Held,
        quantityAtoms: qtyAtoms.toString(),
        stopPriceMicros: stopTrigger.toString(),
        limitPriceMicros: stopLimitMicros.toString(),
      }),
      makeOrder({
        brokerOrderId: tpId,
        parentBrokerOrderId: parentId,
        clientOrderId: `${tpId}-c`,
        symbol: input.symbol,
        side: exitSide,
        orderClass: OrderClass.Bracket,
        orderType: BrokerOrderType.Limit,
        status: OrderStatus.New,
        quantityAtoms: qtyAtoms.toString(),
        limitPriceMicros: profitLimitMicros.toString(),
      }),
    ],
    notionals: [
      [stopId, input.short ? input.shares * stopLimitMicros : -(input.shares * stopLimitMicros)],
      [tpId, input.short ? input.shares * profitLimitMicros : -(input.shares * profitLimitMicros)],
    ],
  }
}

interface CapitalCheckInput {
  readonly auth?: ReturnType<typeof makeAuthority>
  readonly limits?: ExecutionCapitalLimits
  readonly intent: Intent
  readonly account?: Account
  readonly held?: readonly HeldBracketPair[]
  readonly positions?: readonly Position[]
  readonly openOrders?: readonly Order[]
  readonly openNotionals?: readonly (readonly [string, bigint])[]
  readonly ctx?: ExecutionCapitalLimitContext
}

const checkCapitalLimits = (input: CapitalCheckInput) => {
  const held = input.held ?? []
  const notional = BigInt(input.intent.notionalLimitMicros)
  return validateExecutionCapitalLimits(
    input.auth ?? defaultSandboxAuth,
    input.limits ?? v8Limits,
    input.intent,
    {
      account: input.account ?? makeAccount(),
      positions: [...held.map((h) => h.position), ...(input.positions ?? [])],
      openOrders: [...held.flatMap((h) => h.openOrders), ...(input.openOrders ?? [])],
    },
    fixedCapitalPricing(
      notional,
      notional,
      new Map([...held.flatMap((h) => h.notionals), ...(input.openNotionals ?? [])]),
    ),
    input.ctx ?? baseContext(),
  )
}

const failureTag = (exit: Exit.Exit<unknown, unknown>): string | undefined => {
  if (Exit.isSuccess(exit)) return undefined
  const squashed = Cause.squash(exit.cause)
  return typeof squashed === 'object' && squashed !== null && '_tag' in squashed ? String(squashed._tag) : undefined
}

const makeRuntimeSetup = (input: {
  readonly policy?: typeof v8Policy | typeof v7Policy
  readonly intent: Intent
  readonly storedIntent?: Intent
  readonly decision?: RiskDecision
  readonly account: Account
  readonly positions?: readonly Position[]
  readonly openOrders?: readonly Order[]
  readonly sessionDrawdown?: ExecutionCapitalLimitContext['sessionDrawdown'] | null
  readonly peakEquityMicros?: string
  readonly committedXenonTripleRisk?: boolean
  readonly committedEntryReferencePriceMicros?: string
  readonly allowShortBrokerReads?: boolean
  readonly isCloseOnlyIntent?: ExecutionProgramDependencies['isCloseOnlyIntent']
  readonly lockGrant?: () => Effect.Effect<ReturnType<typeof grantedCapitalAuthority>>
  readonly protectionProof?: typeof VerifiedProtectionReleaseSchema.Type
}) => {
  const policy = input.policy ?? v8Policy
  const positions = input.positions ?? []
  const openOrders = input.openOrders ?? []
  const riskContextCalls: (string | undefined)[] = []
  let grantLocks = 0
  let startedRequestHash = ''
  const storedIntent: Intent = { ...(input.storedIntent ?? input.intent), state: IntentState.IoStarted }
  const decision: RiskDecision = input.decision ?? {
    schemaVersion: 'bayn.paper-risk-decision.v1',
    decisionId: storedIntent.riskDecisionId ?? '6'.repeat(64),
    inputHash: '7'.repeat(64),
    intentId: storedIntent.intentId,
    policyHash: storedIntent.policyHash,
    outcome: RiskOutcome.Approved,
    reasonCodes: [],
    decidedAt: activeAt,
    expiresAt: '2026-12-29T18:00:00.000Z',
  }
  const observedAt = decision.decidedAt
  const observed = <A>(value: A) => ({ value, evidence: { ...readEvidence, observedAt } })
  const stored: StoredIntent = {
    intent: storedIntent,
    decision,
    stateVersion: 1,
    updatedAt: observedAt,
  }
  const brokerRead: BrokerReadShape = submissionProjectionFixture({
    account: Effect.succeed(observed(input.account)),
    accountConfiguration: input.allowShortBrokerReads
      ? Effect.succeed(observed({ noShorting: false, shortingEnabled: true, observedAt } as never))
      : Effect.die('unused'),
    assetBySymbol: (symbol) =>
      Effect.succeed(
        observed(
          input.allowShortBrokerReads
            ? {
                ...brokerAssetFixture(symbol, observedAt),
                equityShort: { marginable: true, shortable: true, easyToBorrow: true },
              }
            : brokerAssetFixture(symbol, observedAt),
        ),
      ),
    positions: Effect.succeed(observed(positions)),
    orders: () => Effect.succeed(observed(openOrders)),
    orderById: () => Effect.die('unused'),
    orderByClientId: () => Effect.die('unused'),
    feeActivities: () => Effect.die('unused'),
    fillActivities: () => Effect.die('unused'),
    marketCalendar: () => Effect.die('unused'),
  })
  const deps: ExecutionProgramDependencies = {
    brokerStateCache: {
      record: () => Effect.void,
      invalidate: Effect.void,
      take: () => Effect.succeed(cachedBrokerStateFixture(input.account, positions, openOrders)),
    },
    verifyBrokerStateVersion: () => Effect.succeed(null),
    brokerRead,
    brokerMutation: {
      submit: () => Effect.die('unused'),
      cancel: () => Effect.die('unused'),
    },
    intentStore: {
      read: () => Effect.succeed(Option.some(stored)),
    } as unknown as ExecutionProgramDependencies['intentStore'],
    mutationStore: {
      authorizeSubmit: () => Effect.void,
      beginSubmit: (intentId: string, requestHash: string, consistencyDelayMs: number, occurredAt: string) => {
        startedRequestHash = requestHash
        return Effect.succeed({
          started: true,
          event: {
            schemaVersion: 'bayn.paper-mutation-event.v1' as const,
            eventId: 'e'.repeat(64),
            mutationId: 'f'.repeat(64),
            intentId,
            sequence: 1,
            operation: 'SUBMIT' as const,
            eventType: 'SUBMIT_STARTED' as const,
            requestHash,
            consistencyDelayMs,
            occurredAt,
          },
        })
      },
      submitAccepted: (intentId: string, requestHash: string, order: unknown, evidence: unknown) =>
        Effect.succeed({
          schemaVersion: 'bayn.paper-mutation-event.v1' as const,
          eventId: '1'.repeat(64),
          mutationId: 'f'.repeat(64),
          intentId,
          sequence: 2,
          operation: 'SUBMIT' as const,
          eventType: 'SUBMIT_ACCEPTED' as const,
          requestHash,
          consistencyDelayMs: 0,
          brokerOrderId: (order as { readonly brokerOrderId: string }).brokerOrderId,
          evidence,
          occurredAt: observedAt,
        }),
      submitDenied: () => Effect.die('unexpected submitDenied'),
      submitRejected: () => Effect.die('unexpected submitRejected'),
      submitUnknown: () => Effect.die('unexpected submitUnknown'),
    } as unknown as ExecutionProgramDependencies['mutationStore'],
    writerFence: { check: Effect.void, transaction: (effect) => effect },
    riskPolicy: policy,
    readFinalExecutionRiskContext: (_observedAt, committedTripleRiskIntentId) => {
      riskContextCalls.push(committedTripleRiskIntentId)
      return Effect.succeed({
        dailyTradedNotionalMicros: '0',
        dayStartEquityMicros: input.account.lastEquityMicros,
        peakEquityMicros: input.peakEquityMicros ?? input.account.lastEquityMicros,
        ...(input.sessionDrawdown === null
          ? {}
          : {
              sessionDrawdown: input.sessionDrawdown ?? {
                highWaterEquityMicros: input.account.lastEquityMicros,
                priorDenial: false,
                maxDrawdownBpsFloor: 0,
              },
            }),
        ...(input.committedXenonTripleRisk === undefined
          ? {}
          : { committedXenonTripleRisk: input.committedXenonTripleRisk }),
        ...(input.committedEntryReferencePriceMicros === undefined
          ? {}
          : { committedEntryReferencePriceMicros: input.committedEntryReferencePriceMicros }),
      })
    },
    persistedCapitalGrants: {
      lockForSubmit: () => {
        grantLocks += 1
        if (input.lockGrant === undefined) {
          return Effect.die('research PAPER mandate must not lock a persisted grant')
        }
        return input.lockGrant()
      },
      read: () => Effect.die('unused'),
    },
    currentUtcInstant: Effect.succeed(observedAt),
    entrySubmitExpiresAt: decision.expiresAt,
    closeSubmitExpiresAt: decision.expiresAt,
    ...(input.isCloseOnlyIntent === undefined ? {} : { isCloseOnlyIntent: input.isCloseOnlyIntent }),
    ...(input.protectionProof === undefined
      ? {}
      : { readProtectionSubmit: () => Effect.succeed(input.protectionProof) }),
  }
  return {
    deps,
    riskContextCalls,
    getGrantLocks: () => grantLocks,
    getStartedRequestHash: () => startedRequestHash,
  }
}

const runFinalSubmit = async (
  auth: ReturnType<typeof makeAuthority>,
  intent: Intent,
  deps: ExecutionProgramDependencies,
  closeOnly?: boolean,
) => {
  let posts = 0
  const exit = await Effect.runPromiseExit(
    authorizeFinalBrokerSubmit(
      auth,
      intent,
      Effect.sync(() => {
        posts += 1
      }),
      deps,
      undefined,
      closeOnly,
    ),
  )
  return { exit, posts }
}

describe('v60 triple-risk final broker submit fence', () => {
  test('admits exact V8 absolute boundaries when PAPER Sandbox v60 + V8 + committedXenonTripleRisk=true and rejects +1 micro', () => {
    // Two protected long positions totaling $139,358 + $139,358 = $278,716 (with tight stops so open risk is small).
    // Equity $100,000 -> 300% gross/net = $300,000 (> V8 $278,717), 150% symbol = $150,000 (> V8 $139,358).
    const heldA = makeHeldBracketPair({ symbol: 'NVDA', shares: 1393n })
    const heldB = makeHeldBracketPair({ symbol: 'AMD', shares: 1393n })
    const exactGrossRemaining = 278_717_000_000n - 278_600_000_000n // $117
    // One share risks $1.032039 including entry and conservative stop-limit fees.
    const unitIntent = makeBracketIntent({
      quantityAtoms: '1000000000',
      limitPriceMicros: '100000000',
      notionalLimitMicros: '100000000',
    })

    const boundaryPairs: readonly {
      readonly label: string
      readonly okInput: CapitalCheckInput
      readonly overInput: CapitalCheckInput
      readonly expectedFailure: Record<string, string>
    }[] = [
      {
        label: 'gross $278,717',
        okInput: {
          held: [heldA, heldB],
          intent: makeSingleShareBracket(exactGrossRemaining, '130000000', '116500000', '116000000'),
        },
        overInput: {
          held: [heldA, heldB],
          intent: makeSingleShareBracket(exactGrossRemaining + 1n, '130000000', '116500000', '116000000'),
        },
        expectedFailure: {
          _tag: 'GrossNotionalLimitExceeded',
          limitMicros: '278717000000',
          projectedMicros: '278717000001',
        },
      },
      {
        label: 'order/symbol $139,358',
        okInput: {
          intent: makeSingleShareBracket('139358000000', '150000000000', '139000000000', '138900000000'),
        },
        overInput: {
          intent: makeSingleShareBracket('139358000001', '150000000000', '139000000000', '138900000000'),
        },
        expectedFailure: {
          _tag: 'OrderNotionalLimitExceeded',
          limitMicros: '139358000000',
          proposedMicros: '139358000001',
        },
      },
      {
        label: 'daily loss $12,000',
        okInput: {
          intent: unitIntent,
          account: makeAccount({ lastEquityMicros: '111998967961' }),
          ctx: baseContext({ dayStartEquityMicros: '111998967961', peakEquityMicros: '111998967961' }),
        },
        overInput: {
          intent: unitIntent,
          account: makeAccount({ lastEquityMicros: '112000000001' }),
          ctx: baseContext({ peakEquityMicros: '112000000001' }),
        },
        expectedFailure: {
          _tag: 'DailyLossLimitExceeded',
          limitMicros: '12000000000',
          observedMicros: '12000000001',
        },
      },
      {
        label: 'drawdown $16,867.37',
        okInput: {
          intent: unitIntent,
          ctx: baseContext({ peakEquityMicros: '116866337961' }),
        },
        overInput: {
          intent: unitIntent,
          ctx: baseContext({ peakEquityMicros: '116867370001' }),
        },
        expectedFailure: {
          _tag: 'DrawdownLimitExceeded',
          limitMicros: '16867370000',
          observedMicros: '16867370001',
        },
      },
    ]

    for (const pair of boundaryPairs) {
      expect(Result.isSuccess(checkCapitalLimits(pair.okInput)), `${pair.label} exact`).toBe(true)
      expect(checkCapitalLimits(pair.overInput), `${pair.label} +1`).toMatchObject({
        _tag: 'Failure',
        failure: pair.expectedFailure,
      })
    }

    for (const [budget, ctx] of [
      ['daily', baseContext({ dayStartEquityMicros: '111998967962' })],
      ['drawdown', baseContext({ peakEquityMicros: '116866337962' })],
    ] as const) {
      expect(checkCapitalLimits({ intent: unitIntent, ctx })).toMatchObject({
        _tag: 'Failure',
        failure: {
          _tag: 'ProjectedEntryRiskExceeded',
          budget,
          remainingMicros: '1032038',
          projectedMicros: '1032039',
        },
      })
    }

    // Net exposure exact boundary $278,717 vs +1 micro (using a gross cap higher than V8 to prove net clamp itself).
    const netOver = checkCapitalLimits({
      limits: { ...v8Limits, maxGrossNotionalMicros: '400000000000' },
      held: [heldA, heldB],
      intent: makeSingleShareBracket(exactGrossRemaining + 1n, '130000000', '116500000', '116000000'),
      ctx: baseContext({ maxNetExposureMicros: '400000000000' }),
    })
    expect(netOver).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'GrossNotionalLimitExceeded', limitMicros: '278717000000' },
    })
  })

  test('fails closed to V7 + v56 baseline when triple-risk proof is absent, false, wrong policy, Live, or v59', () => {
    const heldGross = makeHeldBracketPair({ symbol: 'NVDA', shares: 1390n })
    const heldRisk = makeHeldBracketPair({
      symbol: 'NVDA',
      shares: 1000n,
      stopLimitMicros: 96_250_000n, // $3,750 held risk == 375bp of $100,000
      profitLimitMicros: 120_000_000n,
    })
    const heldLong = makeHeldBracketPair({ symbol: 'NVDA', shares: 1000n })
    const unitIntent = makeBracketIntent({
      quantityAtoms: '1000000000',
      limitPriceMicros: '100000000',
      notionalLimitMicros: '100000000',
    })

    const cases: readonly {
      readonly label: string
      readonly auth: ReturnType<typeof makeAuthority>
      readonly ctx: ExecutionCapitalLimitContext
    }[] = [
      {
        label: 'v60+V8 committedXenonTripleRisk=false',
        auth: defaultSandboxAuth,
        ctx: baseContext({ committedXenonTripleRisk: false }),
      },
      {
        label: 'v60+V8 committedXenonTripleRisk=undefined',
        auth: defaultSandboxAuth,
        ctx: baseContext({ committedXenonTripleRisk: undefined }),
      },
      {
        label: 'v60+v7 policy with committedXenonTripleRisk=true',
        auth: defaultSandboxAuth,
        ctx: baseContext({ riskPolicySchemaVersion: 'bayn.execution-risk-policy.v7', committedXenonTripleRisk: true }),
      },
      {
        label: 'v60+undefined policy with committedXenonTripleRisk=true',
        auth: defaultSandboxAuth,
        ctx: baseContext({ riskPolicySchemaVersion: undefined, committedXenonTripleRisk: true }),
      },
      {
        label: 'Live+v60+V8 with committedXenonTripleRisk=true',
        auth: makeAuthority(BrokerEnvironment.Live),
        ctx: baseContext({ committedXenonTripleRisk: true }),
      },
      {
        label: 'v59+V8 with committedXenonTripleRisk=true',
        auth: makeAuthority(BrokerEnvironment.Sandbox, 'bayn.jev.protocol.v59'),
        ctx: baseContext({ committedXenonTripleRisk: true }),
      },
    ]

    const failClosedChecks: readonly {
      readonly label: string
      readonly input: (ctx: ExecutionCapitalLimitContext) => CapitalCheckInput
      readonly expectedFailure: Record<string, string>
    }[] = [
      {
        label: 'gross > V7 $232,264',
        input: (ctx) => ({
          held: [heldGross],
          intent: makeBracketIntent({
            quantityAtoms: '1000000000000',
            limitPriceMicros: '93265000',
            notionalLimitMicros: '93265000000',
            protection: {
              _tag: 'Bracket',
              profitLimitPriceMicros: '110000000',
              stopPriceMicros: '93000000',
              stopLimitPriceMicros: '92900000',
            },
          }),
          ctx,
        }),
        expectedFailure: { _tag: 'GrossNotionalLimitExceeded', limitMicros: '232264000000' },
      },
      {
        label: 'daily loss > V7 $4,000',
        input: (ctx) => ({
          intent: unitIntent,
          account: makeAccount({ lastEquityMicros: '104000000001' }),
          ctx: { ...ctx, dayStartEquityMicros: '104000000001', peakEquityMicros: '104000000001' },
        }),
        expectedFailure: { _tag: 'DailyLossLimitExceeded', limitMicros: '4000000000' },
      },
      {
        label: 'drawdown > V7 $10,000',
        input: (ctx) => ({
          intent: unitIntent,
          ctx: { ...ctx, peakEquityMicros: '110000000001' },
        }),
        expectedFailure: { _tag: 'DrawdownLimitExceeded', limitMicros: '10000000000' },
      },
      {
        label: 'aggregate open risk > 375bp',
        input: (ctx) => ({
          held: [heldRisk],
          intent: makeSingleShareBracket('100000000', '115000000', '99999999', '99999999'), // 1 micro entry risk -> $3,750.000001 total
          ctx,
        }),
        expectedFailure: { _tag: 'ProjectedEntryRiskExceeded', budget: 'open', remainingMicros: '3750000000' },
      },
      {
        label: 'bracket daily budget clamped to V7',
        input: (ctx) => ({
          intent: makeBracketIntent({
            quantityAtoms: '1000000000000',
            limitPriceMicros: '100000000',
            notionalLimitMicros: '100000000000',
            protection: {
              _tag: 'Bracket',
              profitLimitPriceMicros: '115000000',
              stopPriceMicros: '96000000',
              stopLimitPriceMicros: '95999999', // $4,000.001 risk > $4,000 daily budget
            },
          }),
          account: makeAccount({ lastEquityMicros: '100000000000' }),
          ctx: { ...ctx, dayStartEquityMicros: '100000000000', peakEquityMicros: '100000000000' },
        }),
        expectedFailure: { _tag: 'ProjectedEntryRiskExceeded', budget: 'open', remainingMicros: '3750000000' },
      },
      {
        label: 'remaining V7 daily budget $1,000 after $3,000 prior loss',
        input: (ctx) => ({
          intent: makeBracketIntent({
            quantityAtoms: '100000000000',
            limitPriceMicros: '100000000',
            notionalLimitMicros: '10000000000',
            protection: {
              _tag: 'Bracket',
              profitLimitPriceMicros: '115000000',
              stopPriceMicros: '90000000',
              stopLimitPriceMicros: '89999999', // $1,000.0001 risk > $1,000 remaining daily
            },
          }),
          account: makeAccount({ lastEquityMicros: '103000000000' }),
          ctx: { ...ctx, dayStartEquityMicros: '103000000000', peakEquityMicros: '103000000000' },
        }),
        expectedFailure: { _tag: 'ProjectedEntryRiskExceeded', budget: 'daily', remainingMicros: '1000000000' },
      },
      {
        label: 'net cap clamps to V7 $154,873',
        input: (ctx) => ({
          held: [heldLong],
          intent: makeBracketIntent({
            quantityAtoms: '1000000000000',
            limitPriceMicros: '54874000',
            notionalLimitMicros: '54874000000',
            protection: {
              _tag: 'Bracket',
              profitLimitPriceMicros: '70000000',
              stopPriceMicros: '54500000',
              stopLimitPriceMicros: '54400000',
            },
          }),
          ctx,
        }),
        expectedFailure: { _tag: 'NetExposureLimitExceeded', limitMicros: '154873000000' },
      },
    ]

    for (const c of cases) {
      for (const check of failClosedChecks) {
        expect(checkCapitalLimits({ auth: c.auth, ...check.input(c.ctx) }), `${c.label}: ${check.label}`).toMatchObject(
          {
            _tag: 'Failure',
            failure: check.expectedFailure,
          },
        )
      }
    }
  })

  test('enforces dynamic current-equity 300%/300%/150% caps when ON and v56 250%/166.7%/150% when OFF', () => {
    const equity80k = makeAccount({
      equityMicros: '80000000000',
      lastEquityMicros: '80000000000',
      buyingPowerMicros: '400000000000',
    })
    const ctx80kOn = baseContext({
      dayStartEquityMicros: '80000000000',
      peakEquityMicros: '80000000000',
      sessionDrawdown: { highWaterEquityMicros: '80000000000', priorDenial: false, maxDrawdownBpsFloor: 0 },
    })
    const ctx80kOff = { ...ctx80kOn, committedXenonTripleRisk: false }

    // ON @ $80k equity: 150% symbol = $120,000 (< V8 $139,358).
    const symIntent = (micros: string) => makeSingleShareBracket(micros, '130000000000', '119500000000', '119400000000')
    expect(
      Result.isSuccess(checkCapitalLimits({ intent: symIntent('120000000000'), account: equity80k, ctx: ctx80kOn })),
    ).toBe(true)
    expect(checkCapitalLimits({ intent: symIntent('120000000001'), account: equity80k, ctx: ctx80kOn })).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'PositionNotionalLimitExceeded',
        limitMicros: '120000000000',
        projectedMicros: '120000000001',
      },
    })

    // ON @ $80k equity: 300% gross = $240,000 (< V8 $278,717).
    const heldA = makeHeldBracketPair({ symbol: 'NVDA', shares: 1200n })
    const heldB = makeHeldBracketPair({ symbol: 'AMD', shares: 1100n })
    const grossDeltaIntent = (micros: string) =>
      makeSingleShareBracket(micros, '11000000000', '9950000000', '9940000000')
    expect(
      Result.isSuccess(
        checkCapitalLimits({
          held: [heldA, heldB],
          intent: grossDeltaIntent('10000000000'),
          account: equity80k,
          ctx: ctx80kOn,
        }),
      ),
    ).toBe(true)
    expect(
      checkCapitalLimits({
        held: [heldA, heldB],
        intent: grossDeltaIntent('10000000001'),
        account: equity80k,
        ctx: ctx80kOn,
      }),
    ).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'GrossNotionalLimitExceeded',
        limitMicros: '240000000000',
        projectedMicros: '240000000001',
      },
    })

    // OFF @ $80k equity: v56 250% gross = $200,000, 166.7% net = $133,360.
    const heldOff = makeHeldBracketPair({ symbol: 'NVDA', shares: 1000n })
    expect(
      checkCapitalLimits({
        held: [heldOff],
        intent: makeSingleShareBracket('33360000001', '40000000000', '33300000000', '33290000000'),
        account: equity80k,
        ctx: ctx80kOff,
      }),
    ).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'NetExposureLimitExceeded',
        limitMicros: '133360000000',
        projectedMicros: '133360000001',
      },
    })

    const heldOffShort = makeHeldBracketPair({ symbol: 'AMD', shares: 900n, short: true })
    expect(
      checkCapitalLimits({
        held: [heldOff, heldOffShort],
        intent: grossDeltaIntent('10000000001'),
        account: equity80k,
        ctx: ctx80kOff,
      }),
    ).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'GrossNotionalLimitExceeded',
        limitMicros: '200000000000',
        projectedMicros: '200000000001',
      },
    })

    // Non-positive equity fails closed.
    expect(
      Result.isFailure(
        checkCapitalLimits({
          intent: makeSingleShareBracket('1000000', '2000000', '900000', '850000'),
          account: makeAccount({ equityMicros: '0', lastEquityMicros: '0' }),
          ctx: baseContext({ dayStartEquityMicros: '0', peakEquityMicros: '0' }),
        }),
      ),
    ).toBe(true)

    // Tighter persisted grant wins over V8 and dynamic equity caps.
    const tightLimits: ExecutionCapitalLimits = {
      ...v8Limits,
      maxGrossNotionalMicros: '50000000000',
      maxPositionNotionalMicros: '50000000000',
      maxOrderNotionalMicros: '50000000000',
    }
    expect(
      checkCapitalLimits({
        auth: makeAuthority(BrokerEnvironment.Sandbox, 'bayn.jev.protocol.v60', tightLimits, true),
        limits: tightLimits,
        intent: makeSingleShareBracket('50000000001', '60000000000', '49500000000', '49400000000'),
      }),
    ).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'OrderNotionalLimitExceeded', limitMicros: '50000000000' },
    })

    expect(v60PortfolioRiskPolicy.maxPortfolioGrossWeightBps).toBe(30_000)
    expect(v56PortfolioRiskPolicy.maxPortfolioGrossWeightBps).toBe(25_000)
  })

  test('enforces aggregate buying power and 1.5x short collateral including existing uncovered open orders on v60', () => {
    const heldLong = makeHeldBracketPair({ symbol: 'NVDA', shares: 500n })
    const heldShort = makeHeldBracketPair({
      symbol: 'AMD',
      shares: 500n,
      stopLimitMicros: 100_500_000n,
      profitLimitMicros: 85_000_000n,
      short: true,
    })
    const buyMu = makeBracketIntent({
      symbol: 'MU',
      side: OrderSide.Buy,
      quantityAtoms: '1000000000000',
      limitPriceMicros: '100000000',
      notionalLimitMicros: '100000000000',
    })
    const shortMu = makeBracketIntent({
      symbol: 'MU',
      side: OrderSide.Sell,
      quantityAtoms: '1000000000000',
      limitPriceMicros: '100000000',
      notionalLimitMicros: '100000000000', // $100,000 short -> $150,000 collateral
      protection: {
        _tag: 'EquityShortBracket',
        profitLimitPriceMicros: '85000000',
        stopPriceMicros: '100500000',
        stopLimitPriceMicros: '101000000',
      },
    })

    const exceededCases: readonly {
      readonly label: string
      readonly input: CapitalCheckInput
      readonly availableMicros: string
      readonly proposedMicros: string
    }[] = [
      {
        label: 'open buy $100k + short 1.5x collateral $150k',
        input: {
          intent: shortMu,
          ctx: baseContext({ committedShortBidMicros: 100_000_000n }),
          account: makeAccount({ buyingPowerMicros: '249999999999' }),
          openOrders: [makeOrder({ brokerOrderId: 'open-buy-amd' })],
          openNotionals: [['open-buy-amd', 100_000_000_000n]],
        },
        availableMicros: '249999999999',
        proposedMicros: '250002070000',
      },
      {
        label: 'uncovered open buy $120k + new buy $100k',
        input: {
          intent: buyMu,
          account: makeAccount({ buyingPowerMicros: '219999999999' }),
          openOrders: [makeOrder({ brokerOrderId: 'open-buy-amd-120', quantityAtoms: '1200000000000' })],
          openNotionals: [['open-buy-amd-120', 120_000_000_000n]],
        },
        availableMicros: '219999999999',
        proposedMicros: '220000010000',
      },
      {
        label: 'over-covering buy against 500 held short + new buy $100k',
        input: {
          intent: buyMu,
          account: makeAccount({ buyingPowerMicros: '159999999999' }),
          positions: [heldShort.position],
          openOrders: [makeOrder({ brokerOrderId: 'over-cover-amd', quantityAtoms: '600000000000' })],
          openNotionals: [['over-cover-amd', 60_000_000_000n]],
        },
        availableMicros: '159999999999',
        proposedMicros: '160000010000',
      },
    ]

    for (const c of exceededCases) {
      expect(checkCapitalLimits(c.input), c.label).toMatchObject({
        _tag: 'Failure',
        failure: {
          _tag: 'BuyingPowerExceeded',
          availableMicros: c.availableMicros,
          proposedMicros: c.proposedMicros,
        },
      })
    }

    // Covered exit OCO legs on held long & held short contribute 0 funding.
    expect(
      Result.isSuccess(
        checkCapitalLimits({
          intent: buyMu,
          account: makeAccount({ buyingPowerMicros: '100000010000' }),
          held: [heldLong, heldShort],
        }),
      ),
    ).toBe(true)
  })

  test('never blocks close-only flatten, cover, or protective OCO re-arm when every limit is exceeded', () => {
    const distressedAccount = makeAccount({
      equityMicros: '85000000000',
      lastEquityMicros: '100000000000', // $15k daily loss > V8 $12k & V7 $4k
      buyingPowerMicros: '0',
    })
    const distressedCtx = baseContext({
      closeOnly: true,
      committedXenonTripleRisk: false,
      peakEquityMicros: '105000000000', // $20k drawdown > V8 $16,867.37 & V7 $10k
    })
    const positions = [
      makePosition({
        symbol: 'NVDA',
        side: PositionSide.Long,
        quantityAtoms: '1600000000000',
        marketValueMicros: '160000000000',
      }),
      makePosition({
        symbol: 'AMD',
        side: PositionSide.Short,
        quantityAtoms: '-1600000000000',
        marketValueMicros: '-160000000000',
      }),
    ]
    const closeLongBase = {
      symbol: 'NVDA',
      side: OrderSide.Sell,
      quantityAtoms: '1600000000000',
      limitPriceMicros: '99000000',
      notionalLimitMicros: '158400000000',
    }
    const closeShortBase = {
      symbol: 'AMD',
      side: OrderSide.Buy,
      quantityAtoms: '1600000000000',
      limitPriceMicros: '101000000',
      notionalLimitMicros: '161600000000',
    }
    const intents = [
      makeBracketIntent({ ...closeLongBase, protection: undefined }),
      makeBracketIntent({ ...closeShortBase, protection: undefined }),
      makeBracketIntent({
        ...closeLongBase,
        protection: {
          _tag: 'Oco',
          entryDecisionHash: 'd'.repeat(64),
          stopPriceMicros: '95000000',
          stopLimitPriceMicros: '94000000',
          profitLimitPriceMicros: '110000000',
        },
      }),
      makeBracketIntent({
        ...closeShortBase,
        protection: {
          _tag: 'EquityShortOco',
          entryDecisionHash: 'e'.repeat(64),
          stopPriceMicros: '105000000',
          stopLimitPriceMicros: '106000000',
          profitLimitPriceMicros: '90000000',
        },
      }),
    ]

    for (const intent of intents) {
      const res = checkCapitalLimits({ intent, account: distressedAccount, positions, ctx: distressedCtx })
      expect(Result.isSuccess(res), intent.protection?._tag ?? intent.side).toBe(true)
    }
  })

  describe('authorizeFinalBrokerSubmit integration', () => {
    const makeEntryRuntimeSetup = (
      input: Omit<Parameters<typeof makeRuntimeSetup>[0], 'allowShortBrokerReads' | 'isCloseOnlyIntent'>,
    ) => makeRuntimeSetup({ ...input, allowShortBrokerReads: true })

    const afterLoss = makeAccount({
      cashMicros: '92547820000',
      equityMicros: '92547820000',
      lastEquityMicros: '93005280000',
      buyingPowerMicros: '370191280000',
    })
    const entry = (shares: bigint, short = false) =>
      makeBracketIntent({
        side: short ? OrderSide.Sell : OrderSide.Buy,
        quantityAtoms: (shares * 1_000_000_000n).toString(),
        notionalLimitMicros: (shares * 100_000_000n).toString(),
        protection: short
          ? {
              _tag: 'EquityShortBracket',
              profitLimitPriceMicros: '85000000',
              stopPriceMicros: '101500000',
              stopLimitPriceMicros: '101700000',
            }
          : {
              _tag: 'Bracket',
              profitLimitPriceMicros: '115000000',
              stopPriceMicros: '98500000',
              stopLimitPriceMicros: '98300000',
            },
      })

    for (const [enabled, shares, budget] of [
      [false, 380n, '647834740'],
      [true, 1141n, '1943504220'],
    ] as const) {
      test(`checks the ${enabled ? 210 : 70}bp order budget at the executable collar including both fees`, async () => {
        for (const short of [false, true]) {
          const submit = (quantity: bigint) => {
            const intent = entry(quantity, short)
            const { deps } = makeEntryRuntimeSetup({
              intent,
              account: afterLoss,
              peakEquityMicros: '100080975000',
              sessionDrawdown: {
                highWaterEquityMicros: afterLoss.equityMicros,
                priorDenial: false,
                maxDrawdownBpsFloor: 0,
              },
              committedXenonTripleRisk: enabled,
              committedEntryReferencePriceMicros: '100000000',
            })
            return runFinalSubmit(defaultSandboxAuth, intent, deps)
          }
          expect((await submit(shares)).posts).toBe(1)
          expect((shares + 1n) * 1_700_000n).toBeLessThan(BigInt(budget))
          const over = await submit(shares + 1n)
          expect(over.posts).toBe(0)
          expect(Exit.isFailure(over.exit) && Cause.squash(over.exit.cause)).toMatchObject({
            _tag: 'ProjectedEntryRiskExceeded',
            budget: 'order',
            remainingMicros: budget,
            projectedMicros: enabled ? (short ? '1943780000' : '1943742527') : short ? '648510000' : '648501517',
          })
        }
      })
    }

    test('charges held long and short exits once against the 4% session high-water budget without latching a halt', async () => {
      const long = makeHeldBracketPair({ symbol: 'NVDA', shares: 110n, stopLimitMicros: 92_000_000n }) // ~$880 risk
      const short = makeHeldBracketPair({
        symbol: 'AMD',
        short: true,
        shares: 225n,
        stopLimitMicros: 104_980_000n, // ~$1,120.50 risk
        profitLimitMicros: 85_000_000n,
      })
      const submit = (shares: bigint) => {
        const intent = entry(shares)
        const { deps } = makeEntryRuntimeSetup({
          intent,
          account: afterLoss,
          positions: [long.position, short.position],
          openOrders: [...long.openOrders, ...short.openOrders],
          committedXenonTripleRisk: true,
        })
        return runFinalSubmit(defaultSandboxAuth, intent, deps)
      }
      const fits = await submit(730n)
      expect(fits.posts, failureTag(fits.exit)).toBe(1)
      const over = await submit(745n)
      expect(over.posts).toBe(0)
      expect(Exit.isFailure(over.exit) && Cause.squash(over.exit.cause)).toMatchObject({
        _tag: 'ProjectedEntryRiskExceeded',
        budget: 'session',
        remainingMicros: '3262751199',
      })
    })

    test('a V60 PAPER opening order cannot skip the stop budget by omitting its bracket', async () => {
      const intent = makeBracketIntent({ protection: undefined })
      const { deps } = makeEntryRuntimeSetup({ intent, account: afterLoss, committedXenonTripleRisk: true })
      const result = await runFinalSubmit(defaultSandboxAuth, intent, deps)
      expect(result.posts).toBe(0)
      expect(failureTag(result.exit)).toBe('EntryProtectionUnverified')
    })

    test('uses the cash buying power cap for a V60 bracket when shorting is disabled', async () => {
      const intent = entry(100n)
      const submit = (cashMicros: string) => {
        const { deps } = makeEntryRuntimeSetup({
          intent,
          account: { ...afterLoss, shortingEnabled: false, cashMicros },
          committedXenonTripleRisk: true,
        })
        return runFinalSubmit(defaultSandboxAuth, intent, deps)
      }
      expect((await submit('10000010000')).posts).toBe(1)
      const insufficient = await submit('10000009999')
      expect(insufficient.posts).toBe(0)
      expect(failureTag(insufficient.exit)).toBe('BuyingPowerExceeded')
    })

    test('reserves the entry fee on top of buy cash or short collateral at final submission', async () => {
      for (const [short, required] of [
        [false, 100_000_010_000n],
        [true, 150_002_070_000n],
      ] as const) {
        const intent = entry(1000n, short)
        const submit = (power: bigint) => {
          const { deps } = makeEntryRuntimeSetup({
            intent,
            account: { ...afterLoss, buyingPowerMicros: power.toString() },
            committedXenonTripleRisk: true,
            committedEntryReferencePriceMicros: '100000000',
          })
          return runFinalSubmit(defaultSandboxAuth, intent, deps)
        }
        expect((await submit(required)).posts).toBe(1)
        const over = await submit(required - 1n)
        expect(over.posts).toBe(0)
        expect(failureTag(over.exit)).toBe('BuyingPowerExceeded')
      }
    })

    test('keeps the approved bid for short collateral and caps when buying power moves after approval', async () => {
      const intent = {
        ...entry(1000n, true),
        limitPriceMicros: '99900000',
        notionalLimitMicros: '99900000000',
      }
      const required = 150_002_070_000n
      const submit = (power: bigint) => {
        const { deps } = makeEntryRuntimeSetup({
          intent,
          account: { ...afterLoss, buyingPowerMicros: power.toString() },
          sessionDrawdown: {
            highWaterEquityMicros: afterLoss.equityMicros,
            priorDenial: false,
            maxDrawdownBpsFloor: 0,
          },
          committedXenonTripleRisk: true,
          committedEntryReferencePriceMicros: '100000000',
        })
        return runFinalSubmit(defaultSandboxAuth, intent, deps)
      }
      expect((await submit(required)).posts).toBe(1)
      const reduced = await submit(required - 10_000n)
      expect(reduced.posts).toBe(0)
      expect(failureTag(reduced.exit)).toBe('BuyingPowerExceeded')

      const unverified = makeEntryRuntimeSetup({
        intent,
        account: afterLoss,
        committedXenonTripleRisk: true,
      })
      const missing = await runFinalSubmit(defaultSandboxAuth, intent, unverified.deps)
      expect(missing.posts).toBe(0)
      expect(failureTag(missing.exit)).toBe('EntryProtectionUnverified')

      const cap = '99999999999'
      for (const [limits, context, expected] of [
        [{ maxOrderNotionalMicros: cap }, {}, 'OrderNotionalLimitExceeded'],
        [{ maxPositionNotionalMicros: cap }, {}, 'PositionNotionalLimitExceeded'],
        [{ maxGrossNotionalMicros: cap }, {}, 'GrossNotionalLimitExceeded'],
        [{}, { maxNetExposureMicros: cap }, 'NetExposureLimitExceeded'],
        [{}, { maxDailyTradedNotionalMicros: cap }, 'DailyTradedNotionalLimitExceeded'],
      ] as const) {
        const result = checkCapitalLimits({
          intent,
          limits: { ...v8Limits, ...limits },
          ctx: baseContext({ ...context, committedShortBidMicros: 100_000_000n }),
        })
        expect(result).toMatchObject({
          _tag: 'Failure',
          failure: { _tag: expected, limitMicros: cap },
        })
      }
    })

    test('Sandbox v60 + V8 admits elevated 3x submit only when committedXenonTripleRisk=true and passes intentId to DB reader', async () => {
      const held = makeHeldBracketPair({
        symbol: 'NVDA',
        shares: 760n,
        stopLimitMicros: 95_000_000n, // $3,800 open risk = 380bp (> 375bp 1x open, < 400bp 3x session)
      })
      const intent = makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '100000000',
      })
      const onSetup = makeEntryRuntimeSetup({
        intent,
        account: makeAccount(),
        positions: [held.position],
        openOrders: held.openOrders,
        committedXenonTripleRisk: true,
      })
      const onRes = await runFinalSubmit(defaultSandboxAuth, intent, onSetup.deps)
      expect(Exit.isSuccess(onRes.exit)).toBe(true)
      expect(onRes.posts).toBe(1)
      expect(onSetup.riskContextCalls).toEqual([intent.intentId])

      for (const flagValue of [false, undefined] as const) {
        const offSetup = makeEntryRuntimeSetup({
          intent,
          account: makeAccount(),
          positions: [held.position],
          openOrders: held.openOrders,
          ...(flagValue === undefined ? {} : { committedXenonTripleRisk: flagValue }),
        })
        const offRes = await runFinalSubmit(defaultSandboxAuth, intent, offSetup.deps)
        expect(failureTag(offRes.exit)).toBe('ProjectedEntryRiskExceeded')
        expect(offRes.posts).toBe(0)
        expect(offSetup.riskContextCalls).toEqual([intent.intentId])
      }
    })

    test('checks the fresh PAPER account against the recorded session high at the exact 400bp boundary', async () => {
      const intent = makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '100000000',
      })
      for (const committedXenonTripleRisk of [true, false]) {
        for (const [equityMicros, allowed, expectedFailure] of [
          ['96010000000', true, undefined],
          ['96000000001', false, 'ProjectedEntryRiskExceeded'],
          ['96000000000', false, 'SessionDrawdownHalted'],
          ['95999999999', false, 'SessionDrawdownHalted'],
        ] as const) {
          const setup = makeEntryRuntimeSetup({
            intent,
            account: makeAccount({ equityMicros, lastEquityMicros: '99000000000' }),
            peakEquityMicros: '104000000000',
            sessionDrawdown: { highWaterEquityMicros: '100000000000', priorDenial: false, maxDrawdownBpsFloor: 399 },
            committedXenonTripleRisk,
          })
          const result = await runFinalSubmit(defaultSandboxAuth, intent, setup.deps)
          expect(result.posts).toBe(allowed ? 1 : 0)
          expect(failureTag(result.exit)).toBe(expectedFailure)
        }
      }
    })

    test('latches a zero or negative PAPER balance only against a valid session high', async () => {
      const intent = makeBracketIntent()
      for (const committedXenonTripleRisk of [false, true]) {
        for (const equityMicros of ['0', '-1']) {
          const setup = makeEntryRuntimeSetup({
            intent,
            account: makeAccount({ equityMicros }),
            committedXenonTripleRisk,
          })
          const result = await runFinalSubmit(defaultSandboxAuth, intent, setup.deps)
          expect(result.posts).toBe(0)
          expect(failureTag(result.exit)).toBe('SessionDrawdownHalted')
          if (Exit.isFailure(result.exit))
            expect(Cause.squash(result.exit.cause)).toMatchObject({ limitBps: 400, observedBpsFloor: 10_000 })
        }
      }
      for (const [equityMicros, highWaterEquityMicros] of [
        ['-1', '0'],
        ['0', '-1'],
        ['-0', '100000000000'],
        ['-1.25', '100000000000'],
        [(1n << 127n).toString(), '100000000000'],
        [(-(1n << 127n) - 1n).toString(), '100000000000'],
      ] as const) {
        const result = checkCapitalLimits({
          intent,
          account: makeAccount({ equityMicros }),
          ctx: baseContext({ sessionDrawdown: { highWaterEquityMicros, priorDenial: false, maxDrawdownBpsFloor: 0 } }),
        })
        expect(result).toMatchObject({ _tag: 'Failure', failure: { _tag: 'EntryProtectionUnverified' } })
      }
    })

    const { limitPriceMicros: _limitPrice, ...marketBuy } = makeOrder({ orderType: BrokerOrderType.Market })
    test.each([
      {
        otherFailure: 'OpenOrderLimitExceeded',
        openOrders: Array.from({ length: v8Policy.maxOpenOrders }, (_, i) =>
          makeOrder({ brokerOrderId: `pending-${i}`, clientOrderId: `request-${i}` }),
        ),
      },
      { otherFailure: 'PendingSellUncovered', openOrders: [makeOrder({ side: BrokerOrderSide.Sell })] },
      { otherFailure: 'OpenOrderMarketPriceUnbounded', openOrders: [marketBuy] },
    ])('latches a verified session breach before $otherFailure', async ({ openOrders, otherFailure }) => {
      const intent = makeBracketIntent()
      for (const committedXenonTripleRisk of [false, true]) {
        for (const [equityMicros, expected] of [
          ['96000000001', otherFailure],
          ['96000000000', 'SessionDrawdownHalted'],
        ] as const) {
          const setup = makeEntryRuntimeSetup({
            intent,
            openOrders,
            account: makeAccount({ equityMicros }),
            committedXenonTripleRisk,
          })
          const result = await runFinalSubmit(defaultSandboxAuth, intent, setup.deps)
          expect(result.posts).toBe(0)
          expect(failureTag(result.exit)).toBe(expected)
        }
      }
    })

    test('latches the drawdown before rejecting a short with a missing committed bid', async () => {
      const short = entry(100n, true)
      for (const committedXenonTripleRisk of [false, true]) {
        for (const [equityMicros, expected] of [
          ['96000000001', SubmissionDenialReason.EntryProtectionUnverified],
          ['96000000000', SubmissionDenialReason.SessionDrawdownHalted],
        ] as const) {
          const first = makeEntryRuntimeSetup({
            intent: short,
            account: makeAccount({ equityMicros }),
            committedXenonTripleRisk,
          })
          const denied = await runFinalSubmit(defaultSandboxAuth, short, first.deps)
          expect(denied.posts).toBe(0)
          if (!Exit.isFailure(denied.exit)) throw new Error('short submitted without a committed bid')
          const reason = submissionDenialReason(Cause.squash(denied.exit.cause))
          expect(reason).toBe(expected)

          const intent = entry(1n)
          const afterRecovery = makeEntryRuntimeSetup({
            intent,
            account: makeAccount(),
            committedXenonTripleRisk,
            sessionDrawdown: {
              highWaterEquityMicros: '100000000000',
              maxDrawdownBpsFloor: 0,
              priorDenial: reason === SubmissionDenialReason.SessionDrawdownHalted,
            },
          })
          const recovered = await runFinalSubmit(defaultSandboxAuth, intent, afterRecovery.deps)
          expect(recovered.posts).toBe(expected === SubmissionDenialReason.SessionDrawdownHalted ? 0 : 1)
        }
      }
    })

    test('does not latch a session denial from a stale or unrelated account', async () => {
      const intent = makeBracketIntent()
      for (const [account, expected] of [
        [makeAccount({ equityMicros: '0', id: 'unrelated-account' }), 'BrokerAccountMismatch'],
        [makeAccount({ equityMicros: '0', observedAt: '2026-12-29T10:00:00.000Z' }), 'BrokerStateStale'],
      ] as const) {
        const setup = makeEntryRuntimeSetup({ intent, account, committedXenonTripleRisk: true })
        const result = await runFinalSubmit(defaultSandboxAuth, intent, setup.deps)
        expect(result.posts).toBe(0)
        expect(failureTag(result.exit)).toBe(expected)
      }
    })

    test('does not latch a session denial on an off-hours equity bracket attempt', () => {
      for (const offHoursAt of [
        '2026-12-29T13:00:00.000Z', // 08:00:00 ET pre-market
        '2026-12-30T04:59:59.999Z', // 23:59:59.999 ET right before NY midnight
        '2026-12-30T05:05:00.000Z', // 00:05:00 ET after NY midnight
      ]) {
        const intent = makeBracketIntent({ createdAt: offHoursAt })
        const snapshot = {
          account: makeAccount({ equityMicros: '96000000000', observedAt: offHoursAt }),
          asset: brokerAssetFixture(intent.symbol, offHoursAt),
          positions: [],
          openOrders: [],
          accountObservedAt: offHoursAt,
          positionsObservedAt: offHoursAt,
          ordersObservedAt: offHoursAt,
          positionsConfirmedAt: offHoursAt,
          ordersConfirmedAt: offHoursAt,
        }
        const ctx = {
          ...baseContext({
            sessionDrawdown: { highWaterEquityMicros: '100000000000', priorDenial: false, maxDrawdownBpsFloor: 0 },
          }),
          maximumCryptoEntryTakerFeeBps: null,
        }
        const offHours = validateExecutionBrokerSubmitSnapshot(
          defaultSandboxAuth,
          v8Limits,
          intent,
          snapshot,
          offHoursAt,
          ctx,
        )
        expect(Result.isFailure(offHours)).toBe(true)
        if (Result.isFailure(offHours)) {
          expect(submissionDenialReason(offHours.failure)).toBe(SubmissionDenialReason.InstrumentError)
        }
        // Account mismatch still takes precedence over the session clock check.
        const foreign = validateExecutionBrokerSubmitSnapshot(
          defaultSandboxAuth,
          v8Limits,
          intent,
          { ...snapshot, account: { ...snapshot.account, id: 'unrelated-account' } },
          offHoursAt,
          ctx,
        )
        expect(Result.isFailure(foreign)).toBe(true)
        if (Result.isFailure(foreign)) {
          expect(submissionDenialReason(foreign.failure)).toBe(SubmissionDenialReason.AccountMismatch)
        }
      }
    })

    test('prioritizes the session denial even when a 3x entry would also exceed the daily dollar limit', async () => {
      const intent = makeBracketIntent()
      const setup = makeEntryRuntimeSetup({
        intent,
        account: makeAccount({ equityMicros: '87000000000' }),
        committedXenonTripleRisk: true,
      })
      const result = await runFinalSubmit(defaultSandboxAuth, intent, setup.deps)
      expect(result.posts).toBe(0)
      expect(failureTag(result.exit)).toBe('SessionDrawdownHalted')
    })

    test('requires verified session marks on V8 entry even when the broker account has recovered', async () => {
      const intent = makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '100000000',
      })
      for (const [sessionDrawdown, expected] of [
        [null, 'EntryProtectionUnverified'],
        [{ highWaterEquityMicros: '0', priorDenial: false, maxDrawdownBpsFloor: 0 }, 'EntryProtectionUnverified'],
        [
          { highWaterEquityMicros: '100000000000', priorDenial: false, maxDrawdownBpsFloor: 400 },
          'SessionDrawdownHalted',
        ],
      ] as const) {
        const setup = makeEntryRuntimeSetup({
          intent,
          account: makeAccount(),
          committedXenonTripleRisk: true,
          sessionDrawdown,
        })
        const result = await runFinalSubmit(defaultSandboxAuth, intent, setup.deps)
        expect(result.posts).toBe(0)
        expect(failureTag(result.exit)).toBe(expected)
      }
    })

    test('skips DB committed triple-risk lookup on closeOnly and non-v60 V7 submits', async () => {
      const closeIntent = makeBracketIntent({
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: '1000000000000',
        limitPriceMicros: '99000000',
        notionalLimitMicros: '99000000000',
        protection: undefined,
      })
      const closeSetup = makeEntryRuntimeSetup({
        intent: closeIntent,
        sessionDrawdown: { highWaterEquityMicros: '115000000000', priorDenial: false, maxDrawdownBpsFloor: 1500 },
        account: makeAccount({ lastEquityMicros: '115000000000', buyingPowerMicros: '0' }),
        positions: [makePosition()],
        committedXenonTripleRisk: false,
      })
      const closeRes = await runFinalSubmit(defaultSandboxAuth, closeIntent, closeSetup.deps, true)
      expect(Exit.isSuccess(closeRes.exit)).toBe(true)
      expect(closeRes.posts).toBe(1)
      expect(closeSetup.riskContextCalls).toEqual([undefined])

      const v59Intent = makeBracketIntent({
        policyHash: v7PolicyHash,
        quantityAtoms: '100000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '10000000000',
      })
      const v59Setup = makeEntryRuntimeSetup({ policy: v7Policy, intent: v59Intent, account: makeAccount() })
      const v59Res = await runFinalSubmit(
        makeAuthority(BrokerEnvironment.Sandbox, 'bayn.jev.protocol.v59'),
        v59Intent,
        v59Setup.deps,
      )
      expect(Exit.isSuccess(v59Res.exit)).toBe(true)
      expect(v59Res.posts).toBe(1)
      expect(v59Setup.riskContextCalls).toEqual([undefined])
    })

    test('rejects Live + V8 and v59 + V8 immediately before broker IO', async () => {
      const intent = makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '100000000',
      })
      for (const auth of [
        makeAuthority(BrokerEnvironment.Live, 'bayn.jev.protocol.v60'),
        makeAuthority(BrokerEnvironment.Sandbox, 'bayn.jev.protocol.v59'),
      ]) {
        const setup = makeEntryRuntimeSetup({ intent, account: makeAccount() })
        const res = await runFinalSubmit(auth, intent, setup.deps)
        expect(failureTag(res.exit)).toBe('ExecutionRiskPolicyInvalid')
        expect(res.posts).toBe(0)
        expect(setup.riskContextCalls).toEqual([])
      }
    })

    for (const [flags, longShares, shortShares] of [
      [defaultBaynFeatureFlags, 175, 175],
      [TRIPLE_RISK_FLAGS, 527, 480],
    ] as const) {
      test(`releases the exact ${flags.xenonTripleRisk ? '3x' : '1x'} F3 pair after a loss, including the filled first leg`, async () => {
        const heldPositions: HeldPositionSpec[] = []
        let cash = BigInt(afterLoss.equityMicros)
        let power = BigInt(afterLoss.buyingPowerMicros)
        for (const [side, shares] of [
          ['buy', longShares],
          ['sell', shortShares],
        ] as const) {
          const fixture = makeScaleFixture({
            minute: 1,
            shortAllowed: true,
            trending: false,
            flatWithDrift: 'up',
            barVolume: 50_000,
            equityMicros: afterLoss.equityMicros,
            buyingPowerMicros: power.toString(),
            cashMicros: cash.toString(),
            heldPositions,
            xenonFilledSymbols: heldPositions.map(({ symbol }) => symbol),
          })
          const batch = await buildBatchResultForFixture(fixture, flags)
          const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: flags }))
          const pricing = fixture.makePricingSnapshot(
            target.selectedSymbols,
            new Date(Date.parse(batch.decidedAt) + 10).toISOString(),
          )
          const compiled = Result.getOrThrow(
            compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: flags }),
          )
          const doc = await buildAndDecodeExecutionDoc(fixture, compiled, '100080975000', afterLoss.lastEquityMicros)
          expect(doc.dispatchable).toBe(true)
          expect(doc.targetPlan.intentTargets).toHaveLength(1)
          const delta = doc.deltaRisk[0]!
          const decision = delta.evaluation.decision
          expect(decision.outcome).toBe(RiskOutcome.Approved)
          if (!isBracketProtection(delta.protection)) throw new Error('expected a protected opening order')
          const planned = Result.getOrThrow(
            makeExecutionIntentFromDecodedPlan(
              {
                schemaVersion: intentPlanSchemaVersion,
                ...doc.targetPlan.intentTargets[0]!,
                notionalLimitMicros: delta.notionalLimitMicros,
                limitPriceMicros: delta.limitPriceMicros,
                protection: delta.protection,
              },
              doc.bindings.authorityGenerationHash,
            ),
          )
          expect(planned.intentId).toBe(decision.intentId)
          const intent = { ...planned, riskDecisionId: decision.decisionId, state: IntentState.Approved }
          const auth = Result.getOrThrow(
            makeExecutionAuthority({
              brokerIdentity: makeBrokerIdentityFor(BrokerEnvironment.Sandbox, intent.accountId),
              brokerAccess: BrokerAccess.Mutation,
              capitalAuthority: grantedCapitalAuthority(intent.authorityGenerationHash),
              strategy: makeStrategy(),
              observedAt: decision.decidedAt,
            }),
          )
          if (auth.brokerAccess !== BrokerAccess.Mutation) throw new Error('expected test authority')
          const account = {
            ...afterLoss,
            id: intent.accountId,
            observedAt: decision.decidedAt,
            cashMicros: cash.toString(),
            buyingPowerMicros: power.toString(),
          }
          const { deps, riskContextCalls } = makeEntryRuntimeSetup({
            policy: Result.getOrThrow(makeV8PaperExecutionRiskPolicy(intent.accountId, fixture.protocol.universe)),
            account,
            intent,
            decision,
            peakEquityMicros: '100080975000',
            committedXenonTripleRisk: committedTripleRisk(target),
            committedEntryReferencePriceMicros: delta.facts!.state.referencePriceMicros,
            positions: fixture.portfolio.brokerState.positions.map((position) => makePosition(position)),
            openOrders: fixture.protectionGroups?.flatMap((group) => group.parent.value.legs ?? []) ?? [],
          })
          const body = await Effect.runPromise(
            authorizeFinalBrokerSubmit(
              auth,
              intent,
              Effect.sync(() => Result.getOrThrow(orderRequestBody(intent))),
              deps,
            ),
          )
          expect(riskContextCalls).toEqual([planned.intentId])
          expect(body).toMatchObject({
            qty: shares.toString(),
            side,
            order_class: 'bracket',
            limit_price: side === 'buy' ? '100.31' : '100.27',
            stop_loss:
              side === 'buy'
                ? { stop_price: '97.28', limit_price: '97.08' }
                : { stop_price: '103.3', limit_price: '103.51' },
          })
          if (side === 'buy') {
            const cost = BigInt(intent.notionalLimitMicros) + 10_000n
            cash -= cost
            power -= cost
            heldPositions.push({
              symbol: intent.symbol,
              quantityAtoms: intent.quantityAtoms,
              marketPriceMicros: intent.limitPriceMicros,
              stopPriceMicros: delta.protection.stopPriceMicros,
              stopLimitPriceMicros: delta.protection.stopLimitPriceMicros,
              profitLimitPriceMicros: delta.protection.profitLimitPriceMicros,
              profitStatus: flags.xenonTripleRisk ? OrderStatus.Accepted : OrderStatus.New,
            })
          }
        }
      })
    }

    test('a late cent of fees first invalidates the cash cut, then reduces the order budget on reconciliation', async () => {
      // 938 shares at $95.96 cost $1,943.504217 to the $93.89 stop limit: just 3 micros of spare risk.
      const intent = makeBracketIntent({
        quantityAtoms: '938000000000',
        limitPriceMicros: '95960000',
        notionalLimitMicros: '90010480000',
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '115000000',
          stopPriceMicros: '94080000',
          stopLimitPriceMicros: '93890000',
        },
      })
      const setup = (account: Account) =>
        makeEntryRuntimeSetup({
          intent,
          account,
          peakEquityMicros: '100080975000',
          sessionDrawdown: {
            highWaterEquityMicros: afterLoss.equityMicros,
            priorDenial: false,
            maxDrawdownBpsFloor: 0,
          },
          committedXenonTripleRisk: true,
        }).deps
      const initial = setup(afterLoss)
      const posted = setup({
        ...afterLoss,
        cashMicros: (BigInt(afterLoss.cashMicros) - 10_000n).toString(),
        equityMicros: (BigInt(afterLoss.equityMicros) - 10_000n).toString(),
      })
      expect((await runFinalSubmit(defaultSandboxAuth, intent, initial)).posts).toBe(1)
      const stale = await runFinalSubmit(defaultSandboxAuth, intent, { ...initial, brokerRead: posted.brokerRead })
      expect(stale.posts).toBe(0)
      expect(Exit.isFailure(stale.exit) && Cause.squash(stale.exit.cause)).toMatchObject({
        _tag: 'BrokerMutationError',
        denialReason: SubmissionDenialReason.BrokerAccountSnapshotChanged,
      })
      const current = await runFinalSubmit(defaultSandboxAuth, intent, posted)
      expect(current.posts).toBe(0)
      expect(Exit.isFailure(current.exit) && Cause.squash(current.exit.cause)).toEqual({
        _tag: 'ProjectedEntryRiskExceeded',
        budget: 'order',
        remainingMicros: '1943498760',
        projectedMicros: '1943504217',
      })
    })

    test('never releases changed quantities, prices or brackets against the stored entry approval', async () => {
      const storedIntent = entry(380n)
      if (!isBracketProtection(storedIntent.protection)) throw new Error('expected bracket')
      for (const intent of [
        entry(381n),
        { ...storedIntent, decisionHash: 'f'.repeat(64) },
        entry(380n, true),
        { ...storedIntent, limitPriceMicros: '100010000', notionalLimitMicros: '38003800000' },
        { ...storedIntent, protection: { ...storedIntent.protection, stopLimitPriceMicros: '98290000' } },
      ]) {
        const setup = makeEntryRuntimeSetup({
          intent,
          storedIntent,
          account: afterLoss,
          committedXenonTripleRisk: true,
        })
        const res = await runFinalSubmit(defaultSandboxAuth, intent, setup.deps)
        expect(res.posts).toBe(0)
        expect(failureTag(res.exit)).toBe('InvalidRiskDecision')
        expect(setup.riskContextCalls).toEqual([])
      }
    })
  })
})

describe('v60 PAPER research close-only authority end-to-end', () => {
  const closeObservedAt = '2026-12-29T17:19:00.000Z'
  const closeExpiresAt = '2026-12-29T21:00:00.000Z'
  const entryDecisionHash = 'd'.repeat(64)
  const v60Strategy = makeStrategy('bayn.jev.protocol.v60')
  const sandboxIdentity = makeBrokerIdentityFor(BrokerEnvironment.Sandbox)

  const makeIsCloseOnlyIntent =
    (
      closureIntentIds: ReadonlySet<string> = new Set(),
    ): NonNullable<ExecutionProgramDependencies['isCloseOnlyIntent']> =>
    (intentId, knownIntent) =>
      Effect.succeed(
        (knownIntent?.protection !== undefined && !isBracketProtection(knownIntent.protection)) ||
          closureIntentIds.has(intentId),
      )

  const makeCloseRuntimeSetup = (input: {
    readonly intent: Intent
    readonly account: Account
    readonly positions: readonly Position[]
    readonly openOrders?: readonly Order[]
    readonly peakEquityMicros?: string
    readonly closureIntentIds?: ReadonlySet<string>
    readonly lockGrant?: () => Effect.Effect<ReturnType<typeof grantedCapitalAuthority>>
    readonly protectionProof?: typeof VerifiedProtectionReleaseSchema.Type
  }) =>
    makeRuntimeSetup({
      ...input,
      committedXenonTripleRisk: false,
      isCloseOnlyIntent: makeIsCloseOnlyIntent(input.closureIntentIds),
    })

  const resolveSandboxAuthority = async (
    configured: Parameters<typeof resolvePreparedExecutionPolicy>[0]['configured'],
    readPersistedCapitalGrant: Parameters<typeof resolvePreparedExecutionAuthority>[0]['readPersistedCapitalGrant'],
  ) => {
    const policy = Result.getOrThrow(
      resolvePreparedExecutionPolicy({
        configured,
        brokerIdentity: sandboxIdentity,
        preparedGenerationHash: authorityGenerationHash,
      }),
    )
    const resolved = await Effect.runPromise(
      resolvePreparedExecutionAuthority({
        executionPolicy: policy,
        brokerIdentity: sandboxIdentity,
        strategy: v60Strategy,
        observedAt: activeAt,
        readPersistedCapitalGrant,
      }),
    )
    if (resolved.brokerAccess !== BrokerAccess.Mutation) throw new Error('expected mutation authority')
    return resolved
  }

  const resolveDeployedPaperAuthority = async () => {
    const resolved = await resolveSandboxAuthority(
      {
        brokerIdentity: sandboxIdentity,
        brokerAccess: BrokerAccess.ReadOnly,
        capitalAuthority: noCapitalAuthority,
      },
      () => Effect.die('research PAPER mandate must not read persisted grant'),
    )
    expect(resolved.capitalAuthority.persistedGrant).toBeUndefined()
    return resolved
  }

  const resolveGrantedSandboxAuthority = async (limits: ExecutionCapitalLimits, readGrantCalls: string[]) => {
    const grant = makeGrantRecord(sandboxIdentity, v60Strategy, limits)
    const resolved = await resolveSandboxAuthority(
      {
        brokerIdentity: sandboxIdentity,
        brokerAccess: BrokerAccess.Mutation,
        capitalAuthority: {
          _tag: CapitalAuthorityKind.Granted,
          authorityGenerationHash,
          persistedGrantHash: grant.grantHash,
        },
      },
      (grantHash) => {
        readGrantCalls.push(grantHash)
        return Effect.succeed(grantedCapitalAuthority(grant))
      },
    )
    expect(resolved.capitalAuthority.persistedGrant?.grant.grantHash).toBe(grant.grantHash)
    return { authority: resolved, grant }
  }

  const makeCloseOnlyRiskState = (input: {
    readonly symbol: string
    readonly shares: bigint // signed: negative for short
    readonly marketPriceMicros: bigint
    readonly referencePriceMicros: bigint
    readonly expectedExecutionPriceMicros: bigint
    readonly equityMicros?: bigint
    readonly lastEquityMicros?: bigint
    readonly peakEquityMicros?: bigint
    readonly buyingPowerMicros?: bigint
    readonly effectiveAuthority?: Authority
    readonly killState?: KillState
    readonly orders?: readonly RiskState['orders'][number][]
  }): RiskState => {
    const equityMicros = input.equityMicros ?? 100_000_000_000n
    const peakEquityMicros = input.peakEquityMicros ?? equityMicros
    const marketValueMicros = input.shares * input.marketPriceMicros
    const account: RiskState['account'] = {
      schemaVersion: 'bayn.paper-account-snapshot.v2',
      cryptoFeeTier: null,
      accountId,
      status: ContractAccountStatus.Active,
      currency: 'USD',
      cashMicros: equityMicros.toString(),
      equityMicros: equityMicros.toString(),
      buyingPowerMicros: (input.buyingPowerMicros ?? 0n).toString(),
      observedAt: closeObservedAt,
    }
    const positions: RiskState['positions'] = [
      {
        schemaVersion: 'bayn.position.v2',
        accountId,
        symbol: input.symbol,
        quantityAtoms: (input.shares * 1_000_000_000n).toString(),
        averageEntryPriceMicros: input.marketPriceMicros.toString(),
        costBasisMicros: marketValueMicros.toString(),
        marketPriceMicros: input.marketPriceMicros.toString(),
        marketValueMicros: marketValueMicros.toString(),
        unrealizedPnlMicros: '0',
        observedAt: closeObservedAt,
      },
    ]
    const orders = input.orders ?? []
    const accountingHash = '5'.repeat(64)
    const stateHash = Result.getOrThrow(
      reconciledStateHash({
        account,
        positions,
        positionsObservedAt: closeObservedAt,
        orders,
        ordersObservedAt: closeObservedAt,
        accountingHash,
      }),
    )
    const calendar = withProviderSessions({
      schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
      source: 'alpaca-v2-calendar' as const,
      requestedRange: { start: '2026-12-29' as const, end: '2026-12-29' as const },
      timeZone: 'UTC' as const,
      sessions: [
        {
          date: '2026-12-29' as const,
          openAt: '2026-12-29T14:30:00.000Z',
          closeAt: '2026-12-29T21:00:00.000Z',
        },
      ],
    })
    const sessionMaterial = {
      schemaVersion: 'bayn.execution-session-binding.v3' as const,
      planningBrokerState: { observedAt: closeObservedAt, contentHash: stateHash },
      calendar: { ...calendar, normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(calendar)) },
      executionSession: calendar.sessions[0],
      submissionOpenAt: closeObservedAt,
      submissionCutoffAt: '2026-12-29T20:30:00.000Z',
      decisionAfterOpenMs: 0,
      submissionCutoffAfterOpenMs: 6 * 60 * 60_000,
    }
    return {
      schemaVersion: 'bayn.paper-risk-state.v2',
      brokerMode: BrokerMode.Execution,
      account,
      positions,
      positionsObservedAt: closeObservedAt,
      orders,
      ordersObservedAt: closeObservedAt,
      reconciliation: {
        schemaVersion: 'bayn.paper-reconciliation.v1',
        reconciliationId: '7'.repeat(64),
        accountId,
        expectedHash: stateHash,
        observedHash: stateHash,
        contentHash: '8'.repeat(64),
        status: ReconciliationStatus.Exact,
        discrepancies: [],
        reconciledAt: closeObservedAt,
      },
      authority: {
        schemaVersion: 'bayn.paper-authority.v1',
        generationHash: authorityGenerationHash,
        maximum: Authority.Execution,
        effective: input.effectiveAuthority ?? Authority.Execution,
        kill: input.killState ?? KillState.Clear,
        ...(input.killState === KillState.Active ? { reason: 'emergency gap-loss de-risking' } : {}),
        version: 1,
        updatedAt: closeObservedAt,
      },
      authorityObservedAt: closeObservedAt,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: (input.lastEquityMicros ?? equityMicros).toString(),
      peakEquityMicros: peakEquityMicros.toString(),
      accountingHash,
      marketDataSymbol: input.symbol,
      marketDataHash: '9'.repeat(64),
      executionMarketDataHash: '9'.repeat(64),
      referencePriceMicros: input.referencePriceMicros.toString(),
      expectedExecutionPriceMicros: input.expectedExecutionPriceMicros.toString(),
      marketDataObservedAt: closeObservedAt,
      executionSession: {
        ...sessionMaterial,
        bindingHash: Result.getOrThrow(canonicalHashV1Result(sessionMaterial)),
      },
      reservedBuyingPowerMicros: '0',
      evaluatedAt: activeAt,
      closeOnly: true,
      closeOnlyExpiresAt: closeExpiresAt,
    }
  }

  const asPlanned = ({ riskDecisionId: _omitted, ...intent }: Intent): Intent => ({
    ...intent,
    state: IntentState.Planned,
  })

  const makeLongOcoIntent = (shares: bigint, profitPriceMicros = 115_000_000n, intentId = 'a'.repeat(64)): Intent =>
    makeBracketIntent({
      intentId,
      clientOrderId: `v60-oco-long-${shares}`,
      symbol: 'NVDA',
      side: OrderSide.Sell,
      quantityAtoms: (shares * 1_000_000_000n).toString(),
      limitPriceMicros: profitPriceMicros.toString(),
      notionalLimitMicros: (shares * profitPriceMicros).toString(),
      protection: {
        _tag: 'Oco',
        stopPriceMicros: '97000000',
        stopLimitPriceMicros: '96500000',
        profitLimitPriceMicros: profitPriceMicros.toString(),
        entryDecisionHash,
      },
    })

  const makeShortOcoIntent = (shares: bigint, intentId = '2'.repeat(64)): Intent =>
    makeBracketIntent({
      intentId,
      clientOrderId: `v60-oco-short-${shares}`,
      symbol: 'AMD',
      side: OrderSide.Buy,
      quantityAtoms: (shares * 1_000_000_000n).toString(),
      limitPriceMicros: '85000000',
      notionalLimitMicros: (shares * 85_000_000n).toString(),
      protection: {
        _tag: 'EquityShortOco',
        stopPriceMicros: '114500000',
        stopLimitPriceMicros: '115000000',
        profitLimitPriceMicros: '85000000',
        entryDecisionHash,
      },
    })

  const nvda135k = makePosition({
    symbol: 'NVDA',
    side: PositionSide.Long,
    quantityAtoms: '1350000000000', // 1,350 shares @ $100 = $135,000
    costBasisMicros: '135000000000',
    marketValueMicros: '135000000000',
  })
  const amdShort135k = makePosition({
    symbol: 'AMD',
    side: PositionSide.Short,
    quantityAtoms: '-1350000000000', // -1,350 shares @ $100 = -$135,000
    costBasisMicros: '-135000000000',
    marketValueMicros: '-135000000000',
  })

  test('full +15% OCO safety TP ($155,250 > $139,358) passes risk/evaluate and authorizeFinalBrokerSubmit without persistedGrant', async () => {
    const auth = await resolveDeployedPaperAuthority()
    const longOco = makeLongOcoIntent(1350n) // 1,350 * $115 = $155,250
    const shortOco = makeShortOcoIntent(1350n) // stop-limit 1,350 * $115 = $155,250

    for (const [intent, shares, price] of [
      [longOco, 1350n, 115_000_000n],
      [shortOco, -1350n, 85_000_000n],
    ] as const) {
      const riskResult = evaluate({
        intent: asPlanned(intent),
        state: makeCloseOnlyRiskState({
          symbol: intent.symbol,
          shares,
          marketPriceMicros: 100_000_000n,
          referencePriceMicros: price,
          expectedExecutionPriceMicros: price,
        }),
        policy: v8Policy,
      })
      expect(Result.isSuccess(riskResult), intent.protection?._tag).toBe(true)
      if (Result.isSuccess(riskResult)) {
        expect(riskResult.success.decision.outcome).toBe(RiskOutcome.Approved)
        expect(riskResult.success.decision.reasonCodes).toEqual([])
      }
    }

    for (const [intent, positions] of [
      [longOco, [nvda135k]],
      [shortOco, [amdShort135k]],
    ] as const) {
      const setup = makeCloseRuntimeSetup({
        intent,
        account: makeAccount({ buyingPowerMicros: '0' }),
        positions,
      })
      const res = await runFinalSubmit(auth, { ...intent, state: IntentState.Approved }, setup.deps)
      expect(Exit.isSuccess(res.exit), intent.protection?._tag).toBe(true)
      expect(res.posts).toBe(1)
      expect(setup.riskContextCalls).toEqual([undefined])
      expect(setup.getGrantLocks()).toBe(0)
    }
  })

  test('orphaned close-only OCO rejects while orphan leg is open and admits once cleared even with another symbol held', async () => {
    const auth = await resolveDeployedPaperAuthority()
    const replacementOco = makeLongOcoIntent(1350n)
    const orphanStop = makeOrder({
      brokerOrderId: 'nvda-orphan-stop',
      clientOrderId: 'nvda-orphan-stop-c',
      symbol: 'NVDA',
      side: BrokerOrderSide.Sell,
      orderClass: OrderClass.Simple,
      orderType: BrokerOrderType.StopLimit,
      status: OrderStatus.New,
      quantityAtoms: '1350000000000',
      stopPriceMicros: '97000000',
      limitPriceMicros: '96500000',
    })

    const blockedSetup = makeCloseRuntimeSetup({
      intent: replacementOco,
      account: makeAccount({ buyingPowerMicros: '0' }),
      positions: [nvda135k],
      openOrders: [orphanStop],
    })
    const blockedRes = await runFinalSubmit(auth, { ...replacementOco, state: IntentState.Approved }, blockedSetup.deps)
    expect(failureTag(blockedRes.exit)).toBe('CloseOnlyOrderNotReducing')
    expect(blockedRes.posts).toBe(0)

    const otherSymbolHeld = makeHeldBracketPair({ symbol: 'AMD', shares: 1350n, stopLimitMicros: 96_500_000n })
    const clearedSetup = makeCloseRuntimeSetup({
      intent: replacementOco,
      account: makeAccount({ buyingPowerMicros: '0' }),
      positions: [nvda135k, otherSymbolHeld.position],
      openOrders: otherSymbolHeld.openOrders,
    })
    const clearedRes = await runFinalSubmit(auth, { ...replacementOco, state: IntentState.Approved }, clearedSetup.deps)
    expect(Exit.isSuccess(clearedRes.exit)).toBe(true)
    expect(clearedRes.posts).toBe(1)
    expect(clearedSetup.riskContextCalls).toEqual([undefined])
    expect(clearedSetup.getGrantLocks()).toBe(0)
  })

  test('partial +15% close-only OCO admits 1,250 shares alone or alongside 100-share OCO pair and rejects 1,251 shares', async () => {
    const auth = await resolveDeployedPaperAuthority()
    const partial1250 = makeLongOcoIntent(1250n) // 1,250 * $115 = $143,750 > $139,358
    const overClose1251 = makeLongOcoIntent(1251n)
    const open100Pair = makeHeldBracketPair({
      symbol: 'NVDA',
      shares: 100n,
      stopLimitMicros: 96_500_000n,
      parentId: 'nvda-partial-parent',
    }).openOrders.map((order) => ({ ...order, orderClass: OrderClass.OneCancelsOther, status: OrderStatus.New }))

    const scenarios: readonly {
      readonly label: string
      readonly intent: Intent
      readonly openOrders?: readonly Order[]
      readonly expectedFailure?: string
    }[] = [
      { label: '1,250 shares alone', intent: partial1250 },
      { label: '1,250 shares alongside 100-share OCO pair', intent: partial1250, openOrders: open100Pair },
      {
        label: '1,251 shares alongside 100-share OCO pair',
        intent: overClose1251,
        openOrders: open100Pair,
        expectedFailure: 'CloseOnlyOrderNotReducing',
      },
    ]

    for (const s of scenarios) {
      const setup = makeCloseRuntimeSetup({
        intent: s.intent,
        account: makeAccount({ buyingPowerMicros: '0' }),
        positions: [nvda135k],
        ...(s.openOrders === undefined ? {} : { openOrders: s.openOrders }),
      })
      const res = await runFinalSubmit(auth, { ...s.intent, state: IntentState.Approved }, setup.deps)
      if (s.expectedFailure === undefined) {
        expect(Exit.isSuccess(res.exit), s.label).toBe(true)
        expect(res.posts, s.label).toBe(1)
      } else {
        expect(failureTag(res.exit), s.label).toBe(s.expectedFailure)
        expect(res.posts, s.label).toBe(0)
      }
    }
  })

  test('emergency de-risking after >$12k gap loss and >$16,867.37 drawdown succeeds with OBSERVE+ACTIVE and via submitProtectionClose', async () => {
    const auth = await resolveDeployedPaperAuthority()
    const distressedAccount = makeAccount({
      lastEquityMicros: '100000000000', // $100,000
      equityMicros: '82000000000', // $82,000 -> $18,000 daily loss > $12,000 V8 cap
      buyingPowerMicros: '0',
    })
    const peakEquityMicros = '100080975000' // $18,080.975 drawdown > $16,867.37 V8 cap

    const longFlatten = makeBracketIntent({
      intentId: '4'.repeat(64),
      clientOrderId: 'v60-emergency-long',
      symbol: 'NVDA',
      side: OrderSide.Sell,
      quantityAtoms: '1350000000000',
      limitPriceMicros: '104000000',
      notionalLimitMicros: '140400000000', // $140,400 > $139,358
      protection: undefined,
    })
    const shortCover = makeBracketIntent({
      intentId: '5'.repeat(64),
      clientOrderId: 'v60-emergency-short',
      symbol: 'AMD',
      side: OrderSide.Buy,
      quantityAtoms: '1350000000000',
      limitPriceMicros: '115000000',
      notionalLimitMicros: '155250000000', // $155,250 > $139,358
      protection: undefined,
    })

    for (const [intent, shares, price] of [
      [longFlatten, 1350n, 104_000_000n],
      [shortCover, -1350n, 115_000_000n],
    ] as const) {
      const riskResult = evaluate({
        intent: asPlanned(intent),
        state: makeCloseOnlyRiskState({
          symbol: intent.symbol,
          shares,
          marketPriceMicros: 100_000_000n,
          referencePriceMicros: price,
          expectedExecutionPriceMicros: price,
          equityMicros: 82_000_000_000n,
          lastEquityMicros: 100_000_000_000n,
          peakEquityMicros: 100_080_975_000n,
          buyingPowerMicros: 0n,
          effectiveAuthority: Authority.Observe,
          killState: KillState.Active,
        }),
        policy: v8Policy,
      })
      expect(Result.isSuccess(riskResult), intent.clientOrderId).toBe(true)
      if (Result.isSuccess(riskResult)) {
        expect(riskResult.success.decision.outcome).toBe(RiskOutcome.Approved)
        expect(riskResult.success.decision.reasonCodes).toEqual([])
      }
    }

    const closureIntentIds = new Set([longFlatten.intentId, shortCover.intentId])
    for (const [intent, positions] of [
      [longFlatten, [nvda135k]],
      [shortCover, [amdShort135k]],
    ] as const) {
      const setup = makeCloseRuntimeSetup({
        intent,
        account: distressedAccount,
        positions,
        peakEquityMicros,
        closureIntentIds,
      })
      const res = await runFinalSubmit(auth, { ...intent, state: IntentState.Approved }, setup.deps)
      expect(Exit.isSuccess(res.exit), intent.clientOrderId).toBe(true)
      expect(res.posts).toBe(1)
      expect(setup.riskContextCalls).toEqual([undefined])
      expect(setup.getGrantLocks()).toBe(0)
    }

    const proofId = '9'.repeat(64)
    const protectionProof = {
      _tag: 'VerifiedProtectionRelease' as const,
      command: {
        intentId: longFlatten.intentId,
        accountId,
        brokerOrderId: 'released-order-1',
        requestedAt: closeObservedAt,
      },
      acceptedAt: closeObservedAt,
      checkedAt: activeAt,
      root: readResult(makeOrder({ symbol: 'NVDA', status: OrderStatus.Canceled })),
      account: readResult(distressedAccount),
      openOrders: readResult([] as readonly Order[]),
      positions: readResult([nvda135k]),
    } satisfies typeof VerifiedProtectionReleaseSchema.Type
    const pcSetup = makeCloseRuntimeSetup({
      intent: longFlatten,
      account: distressedAccount,
      positions: [nvda135k],
      peakEquityMicros,
      closureIntentIds,
      protectionProof,
    })
    let brokerPosts = 0
    const program = Result.getOrThrow(
      makeExecutionProgram(auth, {
        ...pcSetup.deps,
        brokerMutation: {
          cancel: () => Effect.die('unused'),
          submit: (submitted) => {
            brokerPosts += 1
            return Effect.succeed({
              requestHash: pcSetup.getStartedRequestHash(),
              brokerOrderId: 'accepted-close-1',
              order: makeOrder({
                brokerOrderId: 'accepted-close-1',
                clientOrderId: submitted.clientOrderId,
                symbol: submitted.symbol,
                side: BrokerOrderSide.Sell,
                extendedHours: true,
                quantityAtoms: submitted.quantityAtoms,
                limitPriceMicros: submitted.limitPriceMicros,
              }),
              evidence: {
                requestId: 'pc-submit-test',
                status: 200,
                contentHash: 'b'.repeat(64),
                observedAt: activeAt,
              },
            })
          },
        },
      }),
    )
    const pcExit = await Effect.runPromiseExit(
      program.submitProtectionClose(
        {
          proofId,
          submitExpiresAt: '2026-12-29T18:00:00.000Z',
          bind: Effect.void,
          intent: { ...longFlatten, state: IntentState.Approved },
          riskDecisionId: '6'.repeat(64),
          approvedAt: activeAt,
        },
        0,
      ),
    )
    expect(Exit.isSuccess(pcExit)).toBe(true)
    expect(brokerPosts).toBe(1)
    expect(pcSetup.riskContextCalls).toEqual([undefined])
    expect(pcSetup.getGrantLocks()).toBe(0)
  })

  test('explicit persistedGrant preserves hardCloseLimits on v60 for both order notional and daily loss caps', async () => {
    const readGrantCalls: string[] = []
    const { authority, grant } = await resolveGrantedSandboxAuthority(
      {
        ...v8Limits,
        maxOrderNotionalMicros: '139358000000', // $139,358
        maxDailyLossMicros: '12000000000', // $12,000
      },
      readGrantCalls,
    )
    expect(readGrantCalls).toEqual([grant.grantHash])

    const smallClose = makeBracketIntent({
      intentId: '7'.repeat(64),
      clientOrderId: 'v60-grant-loss-close',
      symbol: 'NVDA',
      side: OrderSide.Sell,
      quantityAtoms: '500000000000', // 500 shares @ $100 = $50,000
      limitPriceMicros: '100000000',
      notionalLimitMicros: '50000000000',
      protection: undefined,
    })
    const exactClose: Intent = {
      ...smallClose,
      intentId: '8'.repeat(64),
      clientOrderId: 'v60-grant-exact-boundary',
      quantityAtoms: '1393580000000',
      notionalLimitMicros: '139358000000', // exact $139,358
    }
    const exactPos = makePosition({
      symbol: 'NVDA',
      side: PositionSide.Long,
      quantityAtoms: '1393580000000',
      costBasisMicros: '139358000000',
      marketValueMicros: '139358000000',
    })

    const cases: readonly {
      readonly label: string
      readonly intent: Intent
      readonly account: Account
      readonly positions: readonly Position[]
      readonly closureIntentIds?: ReadonlySet<string>
      readonly expectedFailure?: string
    }[] = [
      {
        label: '+15% OCO safety TP ($155,250) exceeds grant maxOrderNotionalMicros ($139,358)',
        intent: makeLongOcoIntent(1350n),
        account: makeAccount({ buyingPowerMicros: '0' }),
        positions: [nvda135k],
        expectedFailure: 'OrderNotionalLimitExceeded',
      },
      {
        label: '$18,000 gap loss exceeds $12,000 grant cap even with $50k notional',
        intent: smallClose,
        account: makeAccount({
          lastEquityMicros: '100000000000',
          equityMicros: '82000000000', // $18,000 daily loss > $12,000
          buyingPowerMicros: '0',
        }),
        positions: [nvda135k],
        closureIntentIds: new Set([smallClose.intentId]),
        expectedFailure: 'DailyLossLimitExceeded',
      },
      {
        label: 'exact $139,358 notional and exact $12,000 daily loss admitted',
        intent: exactClose,
        account: makeAccount({
          lastEquityMicros: '100000000000',
          equityMicros: '88000000000', // exact $12,000 daily loss
          buyingPowerMicros: '0',
        }),
        positions: [exactPos],
        closureIntentIds: new Set([exactClose.intentId]),
      },
    ]

    for (const c of cases) {
      const setup = makeCloseRuntimeSetup({
        intent: c.intent,
        account: c.account,
        positions: c.positions,
        ...(c.closureIntentIds === undefined ? {} : { closureIntentIds: c.closureIntentIds }),
        lockGrant: () => Effect.succeed(grantedCapitalAuthority(grant)),
      })
      const res = await runFinalSubmit(authority, { ...c.intent, state: IntentState.Approved }, setup.deps)
      if (c.expectedFailure === undefined) {
        expect(Exit.isSuccess(res.exit), c.label).toBe(true)
        expect(res.posts, c.label).toBe(1)
      } else {
        expect(failureTag(res.exit), c.label).toBe(c.expectedFailure)
        expect(res.posts, c.label).toBe(0)
      }
      expect(setup.getGrantLocks(), c.label).toBe(1)
    }
  })
})
