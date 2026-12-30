import { describe, expect, test } from 'bun:test'
import { Effect, Option, Redacted, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerEnvironment } from '../broker/identity'
import {
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  TimeInForce,
  type Intent,
  type Order,
  type Position,
} from '../execution/contracts'
import type { StoredIntent } from '../execution/intents/domain'
import { makeV8PaperExecutionRiskPolicy } from '../execution/risk-policy'
import { BaynFeatureFlagsStatic } from '../feature-flags/service'
import { canonicalHashV1Result } from '../hash'
import { JevClient, JevError } from '../jev/client'
import { authenticateJevResponse, decodeJevResponse, JevFailure, jevModel, prepareJevRequest } from '../jev/contract'
import { JevExitReason, type JevExitTarget } from '../jev/exit'
import {
  isJevExitAdviceCooldownElapsed,
  JEV_EXIT_ADVICE_EVIDENCE_GAP_RETRY_MS,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  JevExitAdviceStore,
  verifyJevExitAdviceTrigger,
  type JevExitAdvicePositionHistory,
  type JevExitAdviceStoreRecordOutcomeInput,
} from '../jev/exit-advice'
import { jevPositionExitPolicy } from '../jev/exit-policy'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document, decodeJevProtocol } from '../jev/protocol'
import type { IntradayMarketDataService } from '../market-data/intraday/model'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import type { FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import { v58SafetyTakeProfitBps } from '../jev/v47-equity-policy'
import { withFixtureIntentStore, withFixtureMutationStore } from '../testing/execution-stores.test-support'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'

import { buildJevV7Fixture } from './jev-v7-protection.test-support'
import { sandboxExecutionProgram } from './observe-composition-harness.test-support'
import { advancePositionProtection } from './position-protection-interpreter'

const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
const v59 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))
const sh = (shares: number) => BigInt(shares) * quantityScale
const priceWithBps = (priceMicros: bigint, bps: number) => (priceMicros * BigInt(10_000 + bps)) / 10_000n

const makePositionRecord = (
  accountId: string,
  symbol: string,
  shares: number,
  entryMicros: bigint,
  observedAt: string,
): Position => ({
  schemaVersion: 'bayn.position.v2',
  accountId,
  symbol,
  quantityAtoms: sh(shares).toString(),
  averageEntryPriceMicros: entryMicros.toString(),
  marketPriceMicros: entryMicros.toString(),
  costBasisMicros: (BigInt(Math.abs(shares)) * entryMicros).toString(),
  marketValueMicros: (BigInt(Math.abs(shares)) * entryMicros).toString(),
  unrealizedPnlMicros: '0',
  observedAt,
})

const makeRawAdviceResponse = (
  request: ReturnType<typeof prepareJevRequest> extends Result.Result<infer T, unknown>
    ? T extends { readonly request: infer R }
      ? R
      : never
    : never,
  overrides?: {
    readonly regime?: Readonly<Record<string, number>>
    readonly thesisIntact?: number
    readonly adverseReversalConfirmed?: number
    readonly continuationLikely?: number
    readonly winnerExhaustion?: number
  },
) => {
  const regime = overrides?.regime ?? {
    favorable_continuation: 0.05,
    orderly_pullback: 0.05,
    stalled_drift: 0.15,
    adverse_reversal: 0.75,
  }
  const choice = Object.entries(regime).sort((a, b) => b[1] - a[1])[0]![0]
  const probs = { '0': 0.4, '1': 0.45, '2': 0.1, '3': 0.05, '4': 0 }
  const score = Object.entries(probs).reduce((acc, [k, v]) => acc + Number(k) * v, 0)
  const q = JEV_EXIT_ADVICE_QUESTION_NAMES
  const partQuestion = request.questions[q.participationQuality]
  const legend =
    partQuestion?.type === 'score'
      ? Object.fromEntries(partQuestion.criteria.map((description, index) => [String(index), description]))
      : {}
  return {
    model: jevModel,
    answers: {
      [q.evidenceIdentifiable]: { type: 'noul', noul: 0.9 },
      [q.trajectoryRegime]: { type: 'choice', choice, confidence: 0.85, probabilities: regime },
      [q.thesisIntact]: { type: 'noul', noul: overrides?.thesisIntact ?? 0.15 },
      [q.adverseReversalConfirmed]: { type: 'noul', noul: overrides?.adverseReversalConfirmed ?? 0.85 },
      [q.continuationLikely]: { type: 'noul', noul: overrides?.continuationLikely ?? 0.15 },
      [q.participationQuality]: {
        type: 'score',
        score,
        confidence: 0.9,
        probabilities: probs,
        legend,
      },
      [q.winnerExhaustion]: { type: 'noul', noul: overrides?.winnerExhaustion ?? 0.25 },
    },
    usage: { input_tokens: 410, output_tokens: 28 },
  }
}

const makeInMemoryExitAdviceStore = () => {
  const claimedSlots = new Set<string>()
  const claimsByPosition = new Map<string, string[]>()
  const recorded: JevExitAdviceStoreRecordOutcomeInput[] = []
  let readCount = 0
  const historyFor = (cycleId: string, entryDecisionHash: string, symbol: string): JevExitAdvicePositionHistory => {
    const posKey = `${cycleId}:${entryDecisionHash}:${symbol}`
    const slots = claimsByPosition.get(posKey) ?? []
    const latest = slots.toSorted().at(-1)
    return {
      evaluationCount: slots.length,
      latestCheckpointMinuteEndAt: latest ?? null,
    }
  }
  const store: JevExitAdviceStore['Service'] = {
    readPositionHistory: (input): Effect.Effect<JevExitAdvicePositionHistory> =>
      Effect.sync(() => {
        readCount += 1
        return historyFor(input.cycleId, input.entryDecisionHash, input.symbol)
      }),
    claimRequest: (input) =>
      Effect.sync(() => {
        const posKey = `${input.request.cycleId}:${input.entryDecisionHash}:${input.request.symbol}`
        const slotKey = `${posKey}:${input.checkpointMinuteEndAt}`
        if (claimedSlots.has(slotKey)) return 'DUPLICATE' as const
        const history = historyFor(input.request.cycleId, input.entryDecisionHash, input.request.symbol)
        if (!isJevExitAdviceCooldownElapsed(history, input.checkpointMinuteEndAt)) return 'DUPLICATE' as const
        claimedSlots.add(slotKey)
        const list = claimsByPosition.get(posKey) ?? []
        list.push(input.checkpointMinuteEndAt)
        claimsByPosition.set(posKey, list)
        return 'CLAIMED' as const
      }),
    recordOutcome: (input) =>
      Effect.sync(() => {
        recorded.push(input)
      }),
  }
  return {
    store,
    recorded,
    claimedSlots,
    get readCount() {
      return readCount
    },
  }
}

const makeMarketService = (
  symbol: string,
  entryAt: string,
  observedAt: string,
  closes: readonly number[],
  bidPrice: number,
  askPrice: number,
): IntradayMarketDataService => ({
  check: Effect.void,
  verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
  loadSnapshot: (query) =>
    Effect.sync(() => {
      const raw = makeIntradayMomentumTestSnapshot(v60, { ...query, archiveWatermarks: [] }, { [symbol]: 0 })
      const startMs = Math.floor(Date.parse(entryAt) / 60_000) * 60_000
      const priceByMinute = new Map<number, { readonly open: number; readonly close: number }>()
      for (let idx = 0; idx < closes.length; idx++) {
        const close = closes[idx]!
        const open = idx === 0 ? close : closes[idx - 1]!
        priceByMinute.set(startMs + idx * 60_000, { open, close })
      }
      const bars = raw.bars.map((bar) => {
        if (bar.symbol !== symbol) return bar
        const override = priceByMinute.get(Date.parse(bar.eventAt))
        if (override === undefined) return bar
        return {
          ...bar,
          open: override.open,
          high: Math.max(override.open, override.close) + 0.01,
          low: Math.min(override.open, override.close) - 0.01,
          close: override.close,
          volume: 1000,
          vwap: override.close,
        }
      })
      const quote = raw.quotes.map((q) =>
        q.symbol === symbol
          ? {
              ...q,
              feed: 'iex' as const,
              bidPrice,
              askPrice,
              bidSize: 500,
              askSize: 500,
              eventAt: observedAt,
              ingestedAt: observedAt,
            }
          : q,
      )
      return streamingFixtureFromRaw(
        {
          ...raw,
          bars,
          quotes: quote,
        },
        query,
      ).snapshot
    }),
})

const buildScenario = async (options: {
  readonly accountId: string
  readonly protocol?: typeof v60
  readonly symbol?: 'NFLX' | 'INTC'
  readonly entryPriceMicros?: bigint
}) => {
  const protocol = options.protocol ?? v60
  const symbol = options.symbol ?? 'NFLX'
  const entryMicros = options.entryPriceMicros ?? 250_000_000n
  const fx = await buildJevV7Fixture({
    symbol,
    short: false,
    totalShares: 100,
    partialShares: sh(100),
    accountId: options.accountId,
  })
  const stopPriceMicros = priceWithBps(entryMicros, -150)
  const stopLimitPriceMicros = priceWithBps(stopPriceMicros, -20)
  const profitLimitPriceMicros = priceWithBps(entryMicros, v58SafetyTakeProfitBps)
  const plan = {
    ...fx.plan,
    maximumQuantityAtoms: sh(100).toString(),
    levels: {
      ...fx.plan.levels,
      symbol,
      maximumHoldingMinutes: defaultXenonIntradayCorePolicy.preNoonHoldMinutes,
      stopPriceMicros: stopPriceMicros.toString(),
      stopLimitPriceMicros: stopLimitPriceMicros.toString(),
      profitLimitPriceMicros: profitLimitPriceMicros.toString(),
      maximumEntryPriceMicros: entryMicros.toString(),
      source: {
        setup: 'XENON_V2D' as const,
        tag: 'F1_DIR_SEMI' as const,
        targetBasis: 'PROTECTIVE_BRACKET' as const,
      },
    },
  } as FundedEntryExitPlan
  const v8Policy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(fx.accountId, protocol.universe))
  const v8PolicyHash = Result.getOrThrow(canonicalHashV1Result(v8Policy))
  const exitPolicy = jevPositionExitPolicy(protocol, { [symbol]: plan })
  const entryIntent: Intent = {
    ...fx.entryIntent,
    policyHash: v8PolicyHash,
    quantityAtoms: sh(100).toString(),
    limitPriceMicros: entryMicros.toString(),
    notionalLimitMicros: (100n * entryMicros).toString(),
    protection: {
      _tag: 'Bracket',
      stopPriceMicros: stopPriceMicros.toString(),
      stopLimitPriceMicros: stopLimitPriceMicros.toString(),
      profitLimitPriceMicros: profitLimitPriceMicros.toString(),
    },
  }
  const document = {
    ...fx.document,
    orderedIntentIds: [entryIntent.intentId],
    bindings: { ...fx.document.bindings, policyHash: v8PolicyHash },
    strategyDecision: { ...fx.document.strategyDecision, exitPolicy },
  } as typeof fx.document
  const entryAt = fx.entryAt
  const checkAt = utcInstantFromEpochMillis(Date.parse(entryAt) + 16 * 60_000 + 10_000)

  const makeBracketOrders = (observedAt: string) => {
    const parent: Order = {
      ...fx.makeEntryOrder(observedAt, OrderStatus.Filled, sh(100)),
      quantityAtoms: sh(100).toString(),
      limitPriceMicros: entryMicros.toString(),
    }
    const profit: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: fx.accountId,
      brokerOrderId: `${symbol.toLowerCase()}-tp`,
      clientOrderId: `${entryIntent.clientOrderId}-tp`,
      intentId: entryIntent.intentId,
      parentBrokerOrderId: parent.brokerOrderId,
      symbol,
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: sh(100).toString(),
      filledQuantityAtoms: '0',
      limitPriceMicros: profitLimitPriceMicros.toString(),
      status: OrderStatus.New,
      observedAt,
    }
    const stop: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: fx.accountId,
      brokerOrderId: `${symbol.toLowerCase()}-sl`,
      clientOrderId: `${entryIntent.clientOrderId}-sl`,
      intentId: entryIntent.intentId,
      parentBrokerOrderId: parent.brokerOrderId,
      symbol,
      side: OrderSide.Sell,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: sh(100).toString(),
      filledQuantityAtoms: '0',
      stopPriceMicros: stopPriceMicros.toString(),
      limitPriceMicros: stopLimitPriceMicros.toString(),
      status: OrderStatus.New,
      observedAt,
    }
    return { parent, profit, stop }
  }

  const makeRecon = (observedAt: string, orders: readonly Order[]) => {
    const positions = [makePositionRecord(fx.accountId, symbol, 100, entryMicros, observedAt)]
    const base = fx.makeRecon(observedAt, positions, orders)
    const account = {
      ...base.brokerState.account,
      equityMicros: '93514660000',
      buyingPowerMicros: '374058640000',
      observedAt,
    }
    const sortedOrders = orders.toSorted((a, b) => a.brokerOrderId.localeCompare(b.brokerOrderId))
    const hash = Result.getOrThrow(
      reconciledStateHash({
        account,
        positions,
        positionsObservedAt: observedAt,
        orders: sortedOrders,
        ordersObservedAt: observedAt,
        accountingHash: base.brokerState.accountingHash,
      }),
    )
    const reconciliation = { ...base.brokerState.reconciliation, expectedHash: hash, observedHash: hash }
    return {
      ...base,
      report: { ...base.report, reconciliation },
      brokerState: { ...base.brokerState, account, orders: sortedOrders, reconciliation },
      riskContext: {
        ...base.riskContext,
        dayStartEquityMicros: '93514660000',
        peakEquityMicros: '100080975000',
        authority: {
          ...base.riskContext.authority!,
          kill: KillState.Clear,
          updatedAt: observedAt,
        },
      },
    }
  }

  const makePortfolio = (recon: ReturnType<typeof makeRecon>) => {
    const decoded = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Manage,
        brokerState: recon.brokerState,
        entryDecisionHash: document.contentHash,
        exitPolicy,
        protectionIntentIds: [entryIntent.intentId],
        exitRequestedAt: null,
        profitExitRequested: false,
        entryIntentIds: [entryIntent.intentId],
        entryFills: [
          {
            schemaVersion: 'bayn.fill.v2',
            accountId: fx.accountId,
            fillId: `${symbol.toLowerCase()}-entry-fill`,
            brokerOrderId: `${symbol.toLowerCase()}-entry-parent`,
            clientOrderId: entryIntent.clientOrderId,
            intentId: entryIntent.intentId,
            symbol,
            side: entryIntent.side,
            quantityAtoms: sh(100).toString(),
            priceAtoms: (entryMicros * 1_000n).toString(),
            feeMicros: '0',
            occurredAt: entryAt,
          },
        ],
        entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
        protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
      }),
    )
    if (decoded.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
    return decoded
  }

  const protective: StoredIntent[] = [
    {
      intent: entryIntent,
      decision: { ...fx.entryDecision, intentId: entryIntent.intentId, policyHash: v8PolicyHash },
      stateVersion: 1,
      updatedAt: entryAt,
    },
  ]

  return {
    fx,
    protocol,
    symbol,
    plan,
    entryMicros,
    stopPriceMicros,
    entryAt,
    checkAt,
    v8Policy,
    document,
    protective,
    makeBracketOrders,
    makeRecon,
    makePortfolio,
  }
}

const runWithAdvice = async (params: {
  readonly sc: Awaited<ReturnType<typeof buildScenario>>
  readonly at: string
  readonly orders: readonly Order[]
  readonly marketData: IntradayMarketDataService
  readonly jevClient: JevClient['Service']
  readonly adviceStore: JevExitAdviceStore['Service']
  readonly closeDue?: boolean
  readonly recoveryOnly?: boolean
  readonly killed?: boolean
  readonly cancels?: string[]
  readonly canceledTargets?: (JevExitTarget | undefined)[]
}) => {
  const { sc, at, cancels, canceledTargets } = params
  const base = sc.makeRecon(at, params.orders)
  const recon = params.killed
    ? {
        ...base,
        riskContext: { ...base.riskContext, authority: { ...base.riskContext.authority, kill: KillState.Active } },
      }
    : base
  const portfolio = sc.makePortfolio(recon)
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(at))
      return yield* advancePositionProtection({
        input: {
          accountId: sc.fx.accountId,
          authorityGenerationHash: sc.fx.generationHash,
          brokerEnvironment: BrokerEnvironment.Sandbox,
          reconciliationIntervalMs: 30_000,
          reconciliationPassTimeoutMs: 30_000,
          strategy: fixtureRuntime,
          intradayMarketData: params.marketData,
        },
        cycle: sc.fx.cycle,
        document: sc.document,
        policy: sc.v8Policy,
        protocol: sc.protocol,
        reconciliation: recon as unknown as ReconciliationPassResult,
        capability: params.recoveryOnly
          ? { _tag: 'RecoveryOnly' }
          : {
              _tag: 'Mutation',
              executionProgram: {
                ...sandboxExecutionProgram(sc.fx.generationHash),
                cancelProtectionOrder: (intentId, brokerOrderId, exitTarget) =>
                  Effect.sync(() => {
                    cancels?.push(`${intentId}:${brokerOrderId}`)
                    canceledTargets?.push(exitTarget)
                    return {
                      _tag: 'Accepted' as const,
                      phase: 'Fresh' as const,
                      receipt: {
                        command: { intentId, brokerOrderId, accountId: sc.fx.accountId, requestedAt: at },
                        requestHash: 'f'.repeat(64),
                        evidence: { requestId: 'cancel', status: 204, contentHash: 'c'.repeat(64), observedAt: at },
                      },
                    }
                  }),
              },
            },
        closeDue: params.closeDue ?? false,
        closeExpiresAt: sc.fx.cycle.window.executionCloseAt,
      })
    }).pipe(
      withFixtureIntentStore({
        read: (id) => Effect.succeed(Option.fromUndefinedOr(sc.protective.find((r) => r.intent.intentId === id))),
        protectionForCycle: () => Effect.succeed(sc.protective),
        commitClosing: (planned, risk) =>
          Effect.succeed({
            record: {
              intent: { ...planned, state: IntentState.Approved, riskDecisionId: risk.decisionId },
              decision: risk,
              stateVersion: 1,
              updatedAt: at,
            },
            deduplicated: false,
          }),
      }),
      withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
      Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }),
      Effect.provideService(JevClient, params.jevClient),
      Effect.provideService(JevExitAdviceStore, params.adviceStore),
      Effect.provide(BaynFeatureFlagsStatic({ xenonTripleRisk: true })),
      Effect.provide(TestClock.layer()),
    ),
  )
}

describe('Jev exit advice integration with position protection', () => {
  test('FAILED_THESIS dispatches cancelProtectionOrder with reproducible JEV_EXIT_ADVICE target and deduplicates slot', async () => {
    const sc = await buildScenario({ accountId: 'v60-exit-advice-failed' })
    const entryPrice = Number(sc.entryMicros) / 1_000_000
    const closes = Array.from({ length: 16 }, (_, i) => entryPrice * (1 - i * 0.0003))
    const lastClose = closes.at(-1)!
    const orders = sc.makeBracketOrders(sc.checkAt)
    const adviceDb = makeInMemoryExitAdviceStore()
    let calls = 0
    const jevClient: JevClient['Service'] = {
      evaluate: (rawRequest) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(550)
          calls += 1
          const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
          expect(request.state).toHaveProperty('technical')
          expect(request.state).toHaveProperty('tape')
          expect(request.state).toHaveProperty('market')
          const raw = makeRawAdviceResponse(request)
          const decoded = Result.getOrThrow(decodeJevResponse(request, raw))
          const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
          return {
            requestHash,
            responseHash,
            startedAt: new Date(Date.parse(sc.checkAt) + 1).toISOString(),
            completedAt: new Date(Date.parse(sc.checkAt) + 548).toISOString(),
            response: authenticateJevResponse(requestHash, responseHash, decoded),
          }
        }),
    }
    const cancels: string[] = []
    const canceledTargets: (JevExitTarget | undefined)[] = []
    const marketData = makeMarketService(sc.symbol, sc.entryAt, sc.checkAt, closes, lastClose - 0.01, lastClose + 0.01)

    const result = await runWithAdvice({
      sc,
      at: sc.checkAt,
      orders: [orders.parent, orders.profit, orders.stop],
      marketData,
      jevClient,
      adviceStore: adviceDb.store,
      cancels,
      canceledTargets,
    })

    expect(calls).toBe(1)
    expect(adviceDb.recorded.length).toBe(1)
    expect(adviceDb.recorded[0]?.action).toBe('EXIT')
    expect(adviceDb.recorded[0]?.subreason).toBe('FAILED_THESIS')
    expect(cancels).toEqual([`${sc.protective[0]!.intent.intentId}:${orders.profit.brokerOrderId}`])
    expect(result).toMatchObject({ _tag: 'PostMutationReconciliation' })
    const target = canceledTargets[0]
    expect(target?.reason).toBe(JevExitReason.JevExitAdvice)
    if (target?.evidence.trigger.reason === JevExitReason.JevExitAdvice) {
      expect(target.evidence.trigger.advice.decision.subreason).toBe('FAILED_THESIS')
      expect(
        Result.isSuccess(
          verifyJevExitAdviceTrigger({
            cycleId: sc.fx.cycle.identity.cycleId,
            entryDecisionHash: sc.document.contentHash,
            symbol: sc.symbol,
            positionSide: 'LONG',
            firstFillOccurredAt: sc.entryAt,
            exitObservedAt: target.observedAt,
            inferenceValidityMs: sc.protocol.inferenceValidityMs,
            advice: target.evidence.trigger.advice,
          }),
        ),
      ).toBe(true)
    }

    // Second pass in same checkpoint slot deduplicates and never calls JevClient again.
    const secondCancels: string[] = []
    const second = await runWithAdvice({
      sc,
      at: sc.checkAt,
      orders: [orders.parent, orders.profit, orders.stop],
      marketData,
      jevClient,
      adviceStore: adviceDb.store,
      cancels: secondCancels,
    })
    expect(calls).toBe(1)
    expect(secondCancels).toEqual([])
    expect(second).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })
  })

  test('PROTECT_WINNER exits on exhaustion while orderly pullback holds', async () => {
    const sc = await buildScenario({ accountId: 'v60-exit-advice-winner' })
    const entryPrice = Number(sc.entryMicros) / 1_000_000
    const mults = [
      0, 0.001, 0.002, 0.003, 0.004, 0.005, 0.006, 0.006, 0.0055, 0.005, 0.0045, 0.004, 0.0035, 0.003, 0.0027, 0.0025,
    ]
    const closes = mults.map((m) => entryPrice * (1 + m))
    const lastClose = closes.at(-1)!
    const orders = sc.makeBracketOrders(sc.checkAt)
    const marketData = makeMarketService(sc.symbol, sc.entryAt, sc.checkAt, closes, lastClose - 0.01, lastClose + 0.01)

    const pullbackDb = makeInMemoryExitAdviceStore()
    const pullbackCancels: string[] = []
    const pullbackRes = await runWithAdvice({
      sc,
      at: sc.checkAt,
      orders: [orders.parent, orders.profit, orders.stop],
      marketData,
      jevClient: {
        evaluate: (rawRequest) =>
          Effect.sync(() => {
            const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
            const raw = makeRawAdviceResponse(request, {
              thesisIntact: 0.6,
              adverseReversalConfirmed: 0.2,
              continuationLikely: 0.6,
              regime: {
                favorable_continuation: 0.3,
                orderly_pullback: 0.55,
                stalled_drift: 0.1,
                adverse_reversal: 0.05,
              },
            })
            const decoded = Result.getOrThrow(decodeJevResponse(request, raw))
            const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
            return {
              requestHash,
              responseHash,
              startedAt: sc.checkAt,
              completedAt: sc.checkAt,
              response: authenticateJevResponse(requestHash, responseHash, decoded),
            }
          }),
      },
      adviceStore: pullbackDb.store,
      cancels: pullbackCancels,
    })
    expect(pullbackCancels).toEqual([])
    expect(pullbackRes).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })

    const exitDb = makeInMemoryExitAdviceStore()
    const exitCancels: string[] = []
    const canceledTargets: (JevExitTarget | undefined)[] = []
    const exitRes = await runWithAdvice({
      sc,
      at: sc.checkAt,
      orders: [orders.parent, orders.profit, orders.stop],
      marketData,
      jevClient: {
        evaluate: (rawRequest) =>
          Effect.sync(() => {
            const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
            const raw = makeRawAdviceResponse(request, {
              thesisIntact: 0.2,
              adverseReversalConfirmed: 0.85,
              continuationLikely: 0.15,
              regime: {
                favorable_continuation: 0.05,
                orderly_pullback: 0.1,
                stalled_drift: 0.2,
                adverse_reversal: 0.65,
              },
            })
            const decoded = Result.getOrThrow(decodeJevResponse(request, raw))
            const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
            return {
              requestHash,
              responseHash,
              startedAt: sc.checkAt,
              completedAt: sc.checkAt,
              response: authenticateJevResponse(requestHash, responseHash, decoded),
            }
          }),
      },
      adviceStore: exitDb.store,
      cancels: exitCancels,
      canceledTargets,
    })
    expect(exitCancels).toEqual([`${sc.protective[0]!.intent.intentId}:${orders.profit.brokerOrderId}`])
    expect(exitRes).toMatchObject({ _tag: 'PostMutationReconciliation' })
    expect(canceledTargets[0]?.reason).toBe(JevExitReason.JevExitAdvice)
    if (canceledTargets[0]?.evidence.trigger.reason === JevExitReason.JevExitAdvice) {
      expect(canceledTargets[0].evidence.trigger.advice.decision.subreason).toBe('PROTECT_WINNER')
    }
  })

  test('provider failure fails closed to JEV_POSITION_HELD and records FAILED receipt', async () => {
    const sc = await buildScenario({ accountId: 'v60-exit-advice-error' })
    const entryPrice = Number(sc.entryMicros) / 1_000_000
    const closes = Array.from({ length: 16 }, (_, i) => entryPrice * (1 - i * 0.0003))
    const lastClose = closes.at(-1)!
    const orders = sc.makeBracketOrders(sc.checkAt)
    const adviceDb = makeInMemoryExitAdviceStore()
    const cancels: string[] = []
    const res = await runWithAdvice({
      sc,
      at: sc.checkAt,
      orders: [orders.parent, orders.profit, orders.stop],
      marketData: makeMarketService(sc.symbol, sc.entryAt, sc.checkAt, closes, lastClose - 0.01, lastClose + 0.01),
      jevClient: {
        evaluate: () =>
          Effect.fail(
            new JevError({
              failure: JevFailure.Timeout,
              message: 'deadline elapsed',
            }),
          ),
      },
      adviceStore: adviceDb.store,
      cancels,
    })
    expect(cancels).toEqual([])
    expect(res).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })
    expect(adviceDb.recorded.length).toBe(1)
    expect(adviceDb.recorded[0]?.receipt.outcome.status).toBe('FAILED')
    expect(adviceDb.recorded[0]?.action).toBe('HOLD')
  })

  test('a neutral executable price keeps the quote check and avoids the basket read, claim and inference', async () => {
    const sc = await buildScenario({ accountId: 'v60-advice-neutral' })
    const orders = sc.makeBracketOrders(sc.checkAt)
    const price = (Number(sc.entryMicros) / 1_000_000) * 1.0005
    const market = makeMarketService(sc.symbol, sc.entryAt, sc.checkAt, Array(16).fill(price), price, price + 0.01)
    const db = makeInMemoryExitAdviceStore()
    const cancels: string[] = []
    const reads: number[] = []
    let historyReads = 0
    const res = await runWithAdvice({
      sc,
      at: sc.checkAt,
      orders: [orders.parent, orders.profit, orders.stop],
      cancels,
      adviceStore: {
        ...db.store,
        readPositionHistory: (input) => {
          historyReads += 1
          return db.store.readPositionHistory(input)
        },
      },
      marketData: {
        ...market,
        loadSnapshot: (query) => {
          reads.push((query.symbols ?? query.universe).length)
          return market.loadSnapshot(query)
        },
      },
      jevClient: { evaluate: () => Effect.die(new Error('neutral hold must not call Jev')) },
    })
    expect(res).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })
    expect(reads).toEqual([1])
    expect(historyReads).toBe(0)
    expect(db.claimedSlots.size).toBe(0)
    expect(cancels).toEqual([])
  })

  test('preserves verified metering on rejected responses without storing the rejected body', async () => {
    const sc = await buildScenario({ accountId: 'v60-advice-metering' })
    const orders = sc.makeBracketOrders(sc.checkAt)
    const closes = Array.from({ length: 16 }, (_, i) => (Number(sc.entryMicros) / 1_000_000) * (1 - i * 0.0003))
    const price = closes.at(-1)!
    const rejected = { model: jevModel, usage: { input_tokens: 421, output_tokens: 18 }, detail: 'invalid questions' }
    const db = makeInMemoryExitAdviceStore()
    const cancels: string[] = []
    await runWithAdvice({
      sc,
      at: sc.checkAt,
      orders: [orders.parent, orders.profit, orders.stop],
      cancels,
      adviceStore: db.store,
      marketData: makeMarketService(sc.symbol, sc.entryAt, sc.checkAt, closes, price - 0.01, price + 0.01),
      jevClient: {
        evaluate: (input) =>
          Effect.fail(
            new JevError({
              failure: JevFailure.Response,
              message: 'unexpected response',
              requestHash: Result.getOrThrow(prepareJevRequest(input)).requestHash,
              responseHash: Result.getOrThrow(canonicalHashV1Result(rejected)),
              rejectedResponse: Redacted.make(rejected),
            }),
          ),
      },
    })
    expect(cancels).toEqual([])
    const projected = { model: jevModel, usage: rejected.usage }
    expect(db.recorded[0]?.receipt.outcome).toEqual({
      status: 'FAILED',
      failure: JevFailure.Response,
      httpStatus: null,
      rejectedResponse: projected,
      responseHash: Result.getOrThrow(canonicalHashV1Result(projected)),
    })
    expect(db.recorded[0]?.action).toBe('HOLD')
  })

  test('closeDue, RecoveryOnly, and non-V60 (v59) never invoke JevClient', async () => {
    const v60Sc = await buildScenario({ accountId: 'v60-exit-advice-bypass', protocol: v60 })
    const v59Sc = await buildScenario({ accountId: 'v59-exit-advice-bypass', protocol: v59 })
    const entryPrice = Number(v60Sc.entryMicros) / 1_000_000
    const closes = Array.from({ length: 16 }, (_, i) => entryPrice * (1 - i * 0.0003))
    const lastClose = closes.at(-1)!
    const marketData = makeMarketService(
      v60Sc.symbol,
      v60Sc.entryAt,
      v60Sc.checkAt,
      closes,
      lastClose - 0.01,
      lastClose + 0.01,
    )
    let calls = 0
    const jevClient: JevClient['Service'] = {
      evaluate: () => {
        calls += 1
        return Effect.die(new Error('JevClient must not be called'))
      },
    }
    const orders60 = v60Sc.makeBracketOrders(v60Sc.checkAt)
    const cancels: string[] = []
    await runWithAdvice({
      sc: v60Sc,
      at: v60Sc.checkAt,
      orders: [orders60.parent, orders60.profit, orders60.stop],
      marketData,
      jevClient,
      adviceStore: makeInMemoryExitAdviceStore().store,
      killed: true,
      cancels,
    })
    expect(calls).toBe(0)
    expect(cancels).toEqual([])
    await runWithAdvice({
      sc: v60Sc,
      at: v60Sc.checkAt,
      orders: [orders60.parent, orders60.profit, orders60.stop],
      marketData,
      jevClient,
      adviceStore: makeInMemoryExitAdviceStore().store,
      closeDue: true,
      cancels,
    })
    await runWithAdvice({
      sc: v60Sc,
      at: v60Sc.checkAt,
      orders: [orders60.parent, orders60.profit, orders60.stop],
      marketData,
      jevClient,
      adviceStore: makeInMemoryExitAdviceStore().store,
      recoveryOnly: true,
    })
    const orders59 = v59Sc.makeBracketOrders(v59Sc.checkAt)
    await runWithAdvice({
      sc: v59Sc,
      at: v59Sc.checkAt,
      orders: [orders59.parent, orders59.profit, orders59.stop],
      marketData: makeMarketService(
        v59Sc.symbol,
        v59Sc.entryAt,
        v59Sc.checkAt,
        closes,
        lastClose - 0.01,
        lastClose + 0.01,
      ),
      jevClient,
      adviceStore: makeInMemoryExitAdviceStore().store,
    })
    // Unprotected (Absent -> Arm) never invokes JevClient
    await runWithAdvice({
      sc: v60Sc,
      at: v60Sc.checkAt,
      orders: [orders60.parent],
      marketData,
      jevClient,
      adviceStore: makeInMemoryExitAdviceStore().store,
    })
    // Past protective stop breach (ProtectiveStop) never invokes JevClient
    const stopPx = Number(v60Sc.stopPriceMicros) / 1_000_000
    await runWithAdvice({
      sc: v60Sc,
      at: v60Sc.checkAt,
      orders: [orders60.parent, orders60.profit, orders60.stop],
      marketData: makeMarketService(v60Sc.symbol, v60Sc.entryAt, v60Sc.checkAt, closes, stopPx - 1.5, stopPx - 1.0),
      jevClient,
      adviceStore: makeInMemoryExitAdviceStore().store,
      cancels: [],
    })
    // Past MaximumHold deadline never invokes JevClient
    const lateAt = utcInstantFromEpochMillis(Date.parse(v60Sc.entryAt) + 160 * 60_000)
    const lateOrders = v60Sc.makeBracketOrders(lateAt)
    await runWithAdvice({
      sc: v60Sc,
      at: lateAt,
      orders: [lateOrders.parent, lateOrders.profit, lateOrders.stop],
      marketData: makeMarketService(v60Sc.symbol, v60Sc.entryAt, lateAt, closes, lastClose - 0.01, lastClose + 0.01),
      jevClient,
      adviceStore: makeInMemoryExitAdviceStore().store,
      cancels: [],
    })
    expect(calls).toBe(0)
  })

  test('wide spread spends no claim; next tight minute evaluates immediately and enforces 5m cooldown', async () => {
    const sc = await buildScenario({ accountId: 'v60-exit-advice-cooldown' })
    const entryPrice = Number(sc.entryMicros) / 1_000_000
    const closes = Array.from({ length: 20 }, (_, i) => entryPrice * (1 - i * 0.0003))
    const lastClose = closes.at(-1)!
    const adviceDb = makeInMemoryExitAdviceStore()
    let calls = 0
    const jevClient: JevClient['Service'] = {
      evaluate: (rawRequest) =>
        Effect.sync(() => {
          calls += 1
          const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
          const raw = makeRawAdviceResponse(request, {
            thesisIntact: 0.7,
            adverseReversalConfirmed: 0.2,
            continuationLikely: 0.7,
            regime: { favorable_continuation: 0.6, orderly_pullback: 0.2, stalled_drift: 0.1, adverse_reversal: 0.1 },
          })
          const decoded = Result.getOrThrow(decodeJevResponse(request, raw))
          const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
          const now = utcInstantFromEpochMillis(Date.parse(sc.checkAt) + 60_000)
          return {
            requestHash,
            responseHash,
            startedAt: now,
            completedAt: now,
            response: authenticateJevResponse(requestHash, responseHash, decoded),
          }
        }),
    }

    // m=16: wide spread (> 35bp) -> 0 claims, 0 Jev calls
    const wideOrders = sc.makeBracketOrders(sc.checkAt)
    await runWithAdvice({
      sc,
      at: sc.checkAt,
      orders: [wideOrders.parent, wideOrders.profit, wideOrders.stop],
      marketData: makeMarketService(sc.symbol, sc.entryAt, sc.checkAt, closes, lastClose - 0.6, lastClose + 0.6),
      jevClient,
      adviceStore: adviceDb.store,
      cancels: [],
    })
    expect(calls).toBe(0)
    expect(adviceDb.claimedSlots.size).toBe(0)

    // m=17: tight spread -> immediately eligible and records outcome
    const nextMin = utcInstantFromEpochMillis(Date.parse(sc.checkAt) + 60_000)
    const nextOrders = sc.makeBracketOrders(nextMin)
    await runWithAdvice({
      sc,
      at: nextMin,
      orders: [nextOrders.parent, nextOrders.profit, nextOrders.stop],
      marketData: makeMarketService(sc.symbol, sc.entryAt, nextMin, closes, lastClose - 0.01, lastClose + 0.01),
      jevClient,
      adviceStore: adviceDb.store,
      cancels: [],
    })
    expect(calls).toBe(1)
    expect(adviceDb.recorded.length).toBe(1)

    // m=18: within 5m cooldown -> 0 additional calls
    const twoMinLater = utcInstantFromEpochMillis(Date.parse(sc.checkAt) + 120_000)
    const twoMinOrders = sc.makeBracketOrders(twoMinLater)
    await runWithAdvice({
      sc,
      at: twoMinLater,
      orders: [twoMinOrders.parent, twoMinOrders.profit, twoMinOrders.stop],
      marketData: makeMarketService(sc.symbol, sc.entryAt, twoMinLater, closes, lastClose - 0.01, lastClose + 0.01),
      jevClient,
      adviceStore: adviceDb.store,
      cancels: [],
    })
    expect(calls).toBe(1)
  })

  test('phase-close boundary (<120s remaining) skips claim and Jev call even when exitAt is >120s away', async () => {
    const sc = await buildScenario({ accountId: 'v60-exit-advice-phase-close' })
    const entryPrice = Number(sc.entryMicros) / 1_000_000
    // Regular session 2026-09-04 is 13:30Z..20:00Z (390m). P2 phase close = 13:30Z + 330m = 19:00:00.000Z.
    // Fill at 16:31:05Z with 149m hold -> exitAt = 19:00:05Z. At 18:58:03Z, exitAt is 122s away, phase close is 117s away.
    const fillAt = '2026-09-04T16:31:05.000Z'
    const checkAt = '2026-09-04T18:58:03.000Z'
    const basePlan = sc.plan
    const p2Plan = {
      ...basePlan,
      levels: {
        ...basePlan.levels,
        maximumHoldingMinutes: 149,
        source: {
          setup: 'XENON_V2D' as const,
          tag: 'P2_MID_SEMI' as const,
          targetBasis: 'PROTECTIVE_BRACKET' as const,
        },
      },
    } as FundedEntryExitPlan
    const p2ExitPolicy = jevPositionExitPolicy(sc.protocol, { [sc.symbol]: p2Plan })
    const p2Doc = {
      ...sc.document,
      strategyDecision: { ...sc.document.strategyDecision, exitPolicy: p2ExitPolicy },
    } as typeof sc.document
    const p2Sc = {
      ...sc,
      entryAt: fillAt,
      checkAt,
      document: p2Doc,
      makePortfolio: (recon: ReturnType<typeof sc.makeRecon>) => {
        const decoded = Result.getOrThrow(
          decodeJevPortfolio({
            purpose: JevPurpose.Manage,
            brokerState: recon.brokerState,
            entryDecisionHash: p2Doc.contentHash,
            exitPolicy: p2ExitPolicy,
            protectionIntentIds: [sc.protective[0]!.intent.intentId],
            exitRequestedAt: null,
            profitExitRequested: false,
            entryIntentIds: [sc.protective[0]!.intent.intentId],
            entryFills: [
              {
                schemaVersion: 'bayn.fill.v2',
                accountId: sc.fx.accountId,
                fillId: `${sc.symbol.toLowerCase()}-entry-fill-p2`,
                brokerOrderId: `${sc.symbol.toLowerCase()}-entry-parent`,
                clientOrderId: sc.protective[0]!.intent.clientOrderId,
                intentId: sc.protective[0]!.intent.intentId,
                symbol: sc.symbol,
                side: sc.protective[0]!.intent.side,
                quantityAtoms: sh(100).toString(),
                priceAtoms: (sc.entryMicros * 1_000n).toString(),
                feeMicros: '0',
                occurredAt: fillAt,
              },
            ],
            entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
            protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
          }),
        )
        if (decoded.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
        return decoded
      },
    }
    const closes = Array.from({ length: 16 }, (_, i) => entryPrice * (1 - i * 0.0003))
    const lastClose = closes.at(-1)!
    const orders = p2Sc.makeBracketOrders(checkAt)
    const adviceDb = makeInMemoryExitAdviceStore()
    let calls = 0
    await runWithAdvice({
      sc: p2Sc,
      at: checkAt,
      orders: [orders.parent, orders.profit, orders.stop],
      marketData: makeMarketService(sc.symbol, fillAt, checkAt, closes, lastClose - 0.01, lastClose + 0.01),
      jevClient: {
        evaluate: () => {
          calls += 1
          return Effect.die(new Error('phase close < 120s must not invoke Jev'))
        },
      },
      adviceStore: adviceDb.store,
      cancels: [],
    })
    expect(calls).toBe(0)
    expect(adviceDb.claimedSlots.size).toBe(0)
  })

  const runMultiSymbolHoldScenario = async (checkAt: string) => {
    const nflx = await buildScenario({
      accountId: 'v60-exit-advice-multi',
      symbol: 'NFLX',
      entryPriceMicros: 250_000_000n,
    })
    const intcMicros = 50_000_000n
    const intcStopMicros = priceWithBps(intcMicros, -150)
    const intcStopLimitMicros = priceWithBps(intcStopMicros, -20)
    const intcTpMicros = priceWithBps(intcMicros, v58SafetyTakeProfitBps)
    const nflxEntryAt = '2026-09-04T16:00:00.000Z'
    const intcEntryAt = '2026-09-04T15:00:00.000Z'
    const nflxPlan = nflx.plan
    const intcPlan = {
      ...nflxPlan,
      levels: {
        ...nflxPlan.levels,
        symbol: 'INTC',
        stopPriceMicros: intcStopMicros.toString(),
        stopLimitPriceMicros: intcStopLimitMicros.toString(),
        profitLimitPriceMicros: intcTpMicros.toString(),
        maximumEntryPriceMicros: intcMicros.toString(),
      },
    } as FundedEntryExitPlan
    const multiExitPolicy = jevPositionExitPolicy(nflx.protocol, { NFLX: nflxPlan, INTC: intcPlan })
    const intcEntryIntent: Intent = {
      ...nflx.protective[0]!.intent,
      intentId: 'b'.repeat(64),
      clientOrderId: 'intc-entry-client',
      symbol: 'INTC',
      quantityAtoms: sh(100).toString(),
      limitPriceMicros: intcMicros.toString(),
      notionalLimitMicros: (100n * intcMicros).toString(),
      protection: {
        _tag: 'Bracket',
        stopPriceMicros: intcStopMicros.toString(),
        stopLimitPriceMicros: intcStopLimitMicros.toString(),
        profitLimitPriceMicros: intcTpMicros.toString(),
      },
    }
    const multiDoc = {
      ...nflx.document,
      orderedIntentIds: [nflx.protective[0]!.intent.intentId, intcEntryIntent.intentId],
      strategyDecision: { ...nflx.document.strategyDecision, exitPolicy: multiExitPolicy },
    } as typeof nflx.document
    const protective: StoredIntent[] = [
      ...nflx.protective,
      {
        intent: intcEntryIntent,
        decision: {
          ...nflx.fx.entryDecision,
          intentId: intcEntryIntent.intentId,
          policyHash: nflx.protective[0]!.intent.policyHash,
        },
        stateVersion: 1,
        updatedAt: intcEntryAt,
      },
    ]
    const nflxOrders = nflx.makeBracketOrders(checkAt)
    const intcParent: Order = {
      ...nflxOrders.parent,
      brokerOrderId: 'intc-entry-parent',
      clientOrderId: intcEntryIntent.clientOrderId,
      intentId: intcEntryIntent.intentId,
      symbol: 'INTC',
      limitPriceMicros: intcMicros.toString(),
    }
    const intcProfit: Order = {
      ...nflxOrders.profit,
      brokerOrderId: 'intc-tp',
      clientOrderId: `${intcEntryIntent.clientOrderId}-tp`,
      intentId: intcEntryIntent.intentId,
      parentBrokerOrderId: intcParent.brokerOrderId,
      symbol: 'INTC',
      limitPriceMicros: intcTpMicros.toString(),
    }
    const intcStop: Order = {
      ...nflxOrders.stop,
      brokerOrderId: 'intc-sl',
      clientOrderId: `${intcEntryIntent.clientOrderId}-sl`,
      intentId: intcEntryIntent.intentId,
      parentBrokerOrderId: intcParent.brokerOrderId,
      symbol: 'INTC',
      stopPriceMicros: intcStopMicros.toString(),
      limitPriceMicros: intcStopLimitMicros.toString(),
    }
    const allOrders = [
      nflxOrders.parent,
      nflxOrders.profit,
      nflxOrders.stop,
      intcParent,
      intcProfit,
      intcStop,
    ].toSorted((a, b) => a.brokerOrderId.localeCompare(b.brokerOrderId))
    const positions = [
      makePositionRecord(nflx.fx.accountId, 'NFLX', 100, nflx.entryMicros, checkAt),
      makePositionRecord(nflx.fx.accountId, 'INTC', 100, intcMicros, checkAt),
    ]
    const base = nflx.fx.makeRecon(checkAt, positions, allOrders)
    const account = {
      ...base.brokerState.account,
      equityMicros: '93514660000',
      buyingPowerMicros: '374058640000',
      observedAt: checkAt,
    }
    const hash = Result.getOrThrow(
      reconciledStateHash({
        account,
        positions,
        positionsObservedAt: checkAt,
        orders: allOrders,
        ordersObservedAt: checkAt,
        accountingHash: base.brokerState.accountingHash,
      }),
    )
    const reconciliation = { ...base.brokerState.reconciliation, expectedHash: hash, observedHash: hash }
    const recon = {
      ...base,
      report: { ...base.report, reconciliation },
      brokerState: { ...base.brokerState, account, orders: allOrders, reconciliation },
      riskContext: {
        ...base.riskContext,
        dayStartEquityMicros: '93514660000',
        peakEquityMicros: '100080975000',
        authority: { ...base.riskContext.authority!, kill: KillState.Clear, updatedAt: checkAt },
      },
    }
    const portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Manage,
        brokerState: recon.brokerState,
        entryDecisionHash: multiDoc.contentHash,
        exitPolicy: multiExitPolicy,
        protectionIntentIds: [nflx.protective[0]!.intent.intentId, intcEntryIntent.intentId],
        exitRequestedAt: null,
        profitExitRequested: false,
        entryIntentIds: [nflx.protective[0]!.intent.intentId, intcEntryIntent.intentId],
        entryFills: [
          {
            schemaVersion: 'bayn.fill.v2',
            accountId: nflx.fx.accountId,
            fillId: 'intc-fill-m',
            brokerOrderId: intcParent.brokerOrderId,
            clientOrderId: intcEntryIntent.clientOrderId,
            intentId: intcEntryIntent.intentId,
            symbol: 'INTC',
            side: intcEntryIntent.side,
            quantityAtoms: sh(100).toString(),
            priceAtoms: (intcMicros * 1_000n).toString(),
            feeMicros: '0',
            occurredAt: intcEntryAt,
          },
          {
            schemaVersion: 'bayn.fill.v2',
            accountId: nflx.fx.accountId,
            fillId: 'nflx-fill-m',
            brokerOrderId: nflxOrders.parent.brokerOrderId,
            clientOrderId: nflx.protective[0]!.intent.clientOrderId,
            intentId: nflx.protective[0]!.intent.intentId,
            symbol: 'NFLX',
            side: nflx.protective[0]!.intent.side,
            quantityAtoms: sh(100).toString(),
            priceAtoms: (nflx.entryMicros * 1_000n).toString(),
            feeMicros: '0',
            occurredAt: nflxEntryAt,
          },
        ],
        entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
        protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
      }),
    )
    if (portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')

    const nflxEntry = Number(nflx.entryMicros) / 1_000_000
    const intcEntry = Number(intcMicros) / 1_000_000
    const nflxCloses = Array.from({ length: 59 }, (_, i) => nflxEntry * (1 - i * 0.0001))
    const nflxLast = nflxCloses.at(-1)!
    let contextLoads = 0
    const marketData: IntradayMarketDataService = {
      check: Effect.void,
      verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
      loadSnapshot: (query) =>
        Effect.sync(() => {
          if ((query.symbols?.length ?? 0) > 1) contextLoads += 1
          const raw = makeIntradayMomentumTestSnapshot(v60, { ...query, archiveWatermarks: [] }, { NFLX: 0, INTC: 0 })
          const nflxStartMs = Math.floor(Date.parse(nflxEntryAt) / 60_000) * 60_000
          const bars = raw.bars.map((bar) => {
            if (bar.symbol === 'NFLX') {
              const idx = Math.floor((Date.parse(bar.eventAt) - nflxStartMs) / 60_000)
              if (idx >= 0 && idx < nflxCloses.length) {
                const close = nflxCloses[idx]!
                const open = idx === 0 ? close : nflxCloses[idx - 1]!
                return {
                  ...bar,
                  open,
                  high: Math.max(open, close) + 0.01,
                  low: Math.min(open, close) - 0.01,
                  close,
                  volume: 1000,
                  vwap: close,
                }
              }
            }
            if (bar.symbol === 'INTC') {
              return {
                ...bar,
                open: intcEntry,
                high: intcEntry + 0.01,
                low: intcEntry - 0.01,
                close: intcEntry,
                volume: 1000,
                vwap: intcEntry,
              }
            }
            return bar
          })
          const quotes = raw.quotes.map((q) => {
            if (q.symbol === 'NFLX') {
              return {
                ...q,
                feed: 'iex' as const,
                bidPrice: nflxLast - 0.01,
                askPrice: nflxLast + 0.01,
                bidSize: 500,
                askSize: 500,
                eventAt: checkAt,
                ingestedAt: checkAt,
              }
            }
            if (q.symbol === 'INTC') {
              return {
                ...q,
                feed: 'iex' as const,
                bidPrice: intcEntry - 0.01,
                askPrice: intcEntry + 0.01,
                bidSize: 500,
                askSize: 500,
                eventAt: checkAt,
                ingestedAt: checkAt,
              }
            }
            return q
          })
          return streamingFixtureFromRaw({ ...raw, bars, quotes }, query).snapshot
        }),
    }

    const adviceDb = makeInMemoryExitAdviceStore()
    const consultedSymbols: string[] = []
    const cancels: string[] = []
    const canceledReasons: (JevExitReason | undefined)[] = []
    const jevClient: JevClient['Service'] = {
      evaluate: (rawRequest) =>
        Effect.sync(() => {
          const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
          consultedSymbols.push((request.state as { symbol: string }).symbol)
          const raw = makeRawAdviceResponse(request)
          const decoded = Result.getOrThrow(decodeJevResponse(request, raw))
          const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
          return {
            requestHash,
            responseHash,
            startedAt: checkAt,
            completedAt: checkAt,
            response: authenticateJevResponse(requestHash, responseHash, decoded),
          }
        }),
    }

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(checkAt))
        return yield* advancePositionProtection({
          input: {
            accountId: nflx.fx.accountId,
            authorityGenerationHash: nflx.fx.generationHash,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
            intradayMarketData: marketData,
          },
          cycle: nflx.fx.cycle,
          document: multiDoc,
          policy: nflx.v8Policy,
          protocol: nflx.protocol,
          reconciliation: recon as unknown as ReconciliationPassResult,
          capability: {
            _tag: 'Mutation',
            executionProgram: {
              ...sandboxExecutionProgram(nflx.fx.generationHash),
              cancelProtectionOrder: (intentId, brokerOrderId, exitTarget) =>
                Effect.sync(() => {
                  cancels.push(`${intentId}:${brokerOrderId}`)
                  canceledReasons.push(exitTarget?.reason)
                  return {
                    _tag: 'Accepted' as const,
                    phase: 'Fresh' as const,
                    receipt: {
                      command: { intentId, brokerOrderId, accountId: nflx.fx.accountId, requestedAt: checkAt },
                      requestHash: 'f'.repeat(64),
                      evidence: { requestId: 'cancel', status: 204, contentHash: 'c'.repeat(64), observedAt: checkAt },
                    },
                  }
                }),
            },
          },
          closeDue: false,
          closeExpiresAt: nflx.fx.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(protective.find((r) => r.intent.intentId === id))),
          protectionForCycle: () => Effect.succeed(protective),
          commitClosing: (planned, risk) =>
            Effect.succeed({
              record: {
                intent: { ...planned, state: IntentState.Approved, riskDecisionId: risk.decisionId },
                decision: risk,
                stateVersion: 1,
                updatedAt: checkAt,
              },
              deduplicated: false,
            }),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }),
        Effect.provideService(JevClient, jevClient),
        Effect.provideService(JevExitAdviceStore, adviceDb.store),
        Effect.provide(BaynFeatureFlagsStatic({ xenonTripleRisk: true })),
        Effect.provide(TestClock.layer()),
      ),
    )

    return {
      outcome,
      consultedSymbols,
      cancels,
      canceledReasons,
      nflxCancelKey: `${nflx.protective[0]!.intent.intentId}:${nflxOrders.profit.brokerOrderId}`,
      intcCancelKey: `${intcEntryIntent.intentId}:${intcProfit.brokerOrderId}`,
      get contextLoads() {
        return contextLoads
      },
    }
  }

  test('one held symbol nearing MAXIMUM_HOLD does not block Jev consultation for another symbol', async () => {
    // At 16:57:05Z: INTC (119m hold, -30s buffer) ends at 16:58:30Z (85s left: >= 30s reserve, < 120s), NFLX ends at 17:58:30Z.
    const result = await runMultiSymbolHoldScenario('2026-09-04T16:57:05.000Z')
    expect(result.consultedSymbols).toEqual(['NFLX'])
    expect(result.cancels).toEqual([result.nflxCancelKey])
  })

  test('multi-position mandatory close is never delayed when another symbol is eligible for Jev exit advice', async () => {
    // At 16:58:15Z: INTC has 15s left (< 30s safety reserve) -> must not call Jev or run full-session context scans.
    const imminent = await runMultiSymbolHoldScenario('2026-09-04T16:58:15.000Z')
    expect(imminent.consultedSymbols).toEqual([])
    expect(imminent.cancels).toEqual([])
    expect(imminent.contextLoads).toBe(0)
    expect(imminent.outcome).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })

    // At 16:58:30Z: INTC MAXIMUM_HOLD is due now -> cancels INTC immediately without consulting Jev.
    const dueNow = await runMultiSymbolHoldScenario('2026-09-04T16:58:30.000Z')
    expect(dueNow.consultedSymbols).toEqual([])
    expect(dueNow.contextLoads).toBe(0)
    expect(dueNow.cancels).toEqual([dueNow.intcCancelKey])
    expect(dueNow.canceledReasons).toEqual([JevExitReason.MaximumHold])
  })

  test('1Hz replay bounds history reads and full-session scans on smooth winners and across cooldown', async () => {
    const sc = await buildScenario({ accountId: 'v60-exit-advice-bounded' })
    const entryPrice = Number(sc.entryMicros) / 1_000_000
    // Smooth winner: steady climb to +40bp with zero giveback (IWM-like)
    const smoothCloses = Array.from({ length: 30 }, (_, i) => entryPrice * (1 + Math.min(i, 20) * 0.0002))
    const smoothLast = smoothCloses.at(-1)!
    let contextLoads = 0
    const makeTickMarket = (at: string): IntradayMarketDataService => ({
      check: Effect.void,
      verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
      loadSnapshot: (query) =>
        Effect.sync(() => {
          if ((query.symbols?.length ?? 0) > 1) contextLoads += 1
          return Effect.runSync(
            makeMarketService(
              sc.symbol,
              sc.entryAt,
              at,
              smoothCloses,
              smoothLast - 0.01,
              smoothLast + 0.01,
            ).loadSnapshot(query),
          )
        }),
    })
    const adviceDb = makeInMemoryExitAdviceStore()
    let jevCalls = 0
    const jevClient: JevClient['Service'] = {
      evaluate: () => {
        jevCalls += 1
        return Effect.die(new Error('smooth winner must not invoke Jev'))
      },
    }

    // 3 completed minutes * 60 1Hz ticks = 180 ticks (14:47:01..14:49:59)
    const startMs = Date.parse('2026-09-04T14:47:01.000Z')
    for (let sec = 0; sec < 180; sec++) {
      const at = utcInstantFromEpochMillis(startMs + sec * 1_000)
      const tickOrders = sc.makeBracketOrders(at)
      await runWithAdvice({
        sc,
        at,
        orders: [tickOrders.parent, tickOrders.profit, tickOrders.stop],
        marketData: makeTickMarket(at),
        jevClient,
        adviceStore: adviceDb.store,
        cancels: [],
      })
    }
    expect(jevCalls).toBe(0)
    expect(adviceDb.readCount).toBeLessThanOrEqual(3)
    expect(contextLoads).toBeLessThanOrEqual(3)

    // Repeated HOLDs across a 5-minute cooldown at 1Hz: 0 DB reads and 0 context scans during cooldown.
    const holdDb = makeInMemoryExitAdviceStore()
    const failedCloses = Array.from({ length: 30 }, (_, i) => entryPrice * (1 - i * 0.0003))
    const failedLast = failedCloses.at(-1)!
    let holdContextLoads = 0
    let holdJevCalls = 0
    const makeHoldClient = (at: string): JevClient['Service'] => ({
      evaluate: (rawRequest) =>
        Effect.sync(() => {
          holdJevCalls += 1
          const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
          const raw = makeRawAdviceResponse(request, {
            thesisIntact: 0.8,
            adverseReversalConfirmed: 0.1,
            continuationLikely: 0.7,
            regime: {
              favorable_continuation: 0.5,
              orderly_pullback: 0.3,
              stalled_drift: 0.1,
              adverse_reversal: 0.1,
            },
          })
          const decoded = Result.getOrThrow(decodeJevResponse(request, raw))
          const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
          return {
            requestHash,
            responseHash,
            startedAt: at,
            completedAt: at,
            response: authenticateJevResponse(requestHash, responseHash, decoded),
          }
        }),
    })
    const makeHoldMarket = (at: string): IntradayMarketDataService => ({
      check: Effect.void,
      verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
      loadSnapshot: (query) =>
        Effect.sync(() => {
          if ((query.symbols?.length ?? 0) > 1) holdContextLoads += 1
          return Effect.runSync(
            makeMarketService(
              sc.symbol,
              sc.entryAt,
              at,
              failedCloses,
              failedLast - 0.01,
              failedLast + 0.01,
            ).loadSnapshot(query),
          )
        }),
    })
    for (let sec = 0; sec < 301; sec += 1) {
      const at = utcInstantFromEpochMillis(startMs + sec * 1_000)
      const tickOrders = sc.makeBracketOrders(at)
      await runWithAdvice({
        sc,
        at,
        orders: [tickOrders.parent, tickOrders.profit, tickOrders.stop],
        marketData: makeHoldMarket(at),
        jevClient: makeHoldClient(at),
        adviceStore: holdDb.store,
        cancels: [],
      })
      if (sec === 299) {
        expect(holdJevCalls).toBe(1)
        expect(holdDb.readCount).toBe(1)
        expect(holdContextLoads).toBe(1)
      }
    }
    expect(holdJevCalls).toBe(2)
    expect(holdDb.readCount).toBe(2)
    expect(holdContextLoads).toBe(2)
  }, 30_000)

  test('fresh quote rechecks within the same window trigger Jev with zero extra full-session scans', async () => {
    const sc = await buildScenario({ accountId: 'v60-exit-advice-fresh-quote' })
    const entryPrice = Number(sc.entryMicros) / 1_000_000
    const px = (bps: number) => entryPrice * (1 + bps / 10_000)
    // Sustained peak +45bp (2 bars at +45bp), last bar closed at +25bp -> bar-confirmed giveback ~20bp
    const closes = [0, 10, 20, 30, 40, 45, 45, 40, 36, 32, 30, 28, 27, 26, 25, 25].map(px)
    const adviceDb = makeInMemoryExitAdviceStore()
    let contextLoads = 0
    let pricingLoads = 0
    let jevCalls = 0
    const makeDynamicMarket = (at: string, quoteBps: number): IntradayMarketDataService => ({
      check: Effect.void,
      verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
      loadSnapshot: (query) =>
        Effect.sync(() => {
          if ((query.symbols?.length ?? 0) === 1) pricingLoads += 1
          else contextLoads += 1
          const p = px(quoteBps)
          return Effect.runSync(
            makeMarketService(sc.symbol, sc.entryAt, at, closes, p - 0.01, p + 0.01).loadSnapshot(query),
          )
        }),
    })
    const jevClient: JevClient['Service'] = {
      evaluate: (rawRequest) =>
        Effect.sync(() => {
          jevCalls += 1
          const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
          const raw = makeRawAdviceResponse(request, {
            thesisIntact: 0.2,
            adverseReversalConfirmed: 0.85,
            continuationLikely: 0.15,
            winnerExhaustion: 0.8,
            regime: {
              favorable_continuation: 0.05,
              orderly_pullback: 0.1,
              stalled_drift: 0.2,
              adverse_reversal: 0.65,
            },
          })
          const decoded = Result.getOrThrow(decodeJevResponse(request, raw))
          const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
          const t = '2026-09-04T14:47:20.000Z'
          return {
            requestHash,
            responseHash,
            startedAt: t,
            completedAt: t,
            response: authenticateJevResponse(requestHash, responseHash, decoded),
          }
        }),
    }

    // Tick 1 at 14:47:01Z: quote at +38bp (giveback ~7bp < 15bp) -> NEUTRAL, caches window snapshot
    const t1 = '2026-09-04T14:47:01.000Z'
    const o1 = sc.makeBracketOrders(t1)
    await runWithAdvice({
      sc,
      at: t1,
      orders: [o1.parent, o1.profit, o1.stop],
      marketData: makeDynamicMarket(t1, 38),
      jevClient,
      adviceStore: adviceDb.store,
      cancels: [],
    })
    expect(contextLoads).toBe(1)
    expect(jevCalls).toBe(0)

    // Tick 20 at 14:47:20Z: fresh quote drops to +20bp (giveback ~25bp) -> reuses window snapshot, calls Jev, cancels!
    const t2 = '2026-09-04T14:47:20.000Z'
    const o2 = sc.makeBracketOrders(t2)
    const cancels: string[] = []
    await runWithAdvice({
      sc,
      at: t2,
      orders: [o2.parent, o2.profit, o2.stop],
      marketData: makeDynamicMarket(t2, 20),
      jevClient,
      adviceStore: adviceDb.store,
      cancels,
    })
    expect(contextLoads).toBe(1)
    expect(pricingLoads).toBe(3)
    expect(jevCalls).toBe(1)
    expect(cancels).toEqual([`${sc.protective[0]!.intent.intentId}:${o2.profit.brokerOrderId}`])
  })

  test('truthfully backs off and retries on stale rangeEndAt evidence gaps and binds causal minute boundary', async () => {
    const sc = await buildScenario({ accountId: 'v60-exit-advice-gap-boundary' })
    const entryPrice = Number(sc.entryMicros) / 1_000_000
    const closes = Array.from({ length: 16 }, (_, i) => entryPrice * (1 - i * 0.0003))
    const lastClose = closes.at(-1)!
    const adviceDb = makeInMemoryExitAdviceStore()
    let contextLoads = 0
    const requestedRangeEnds: string[] = []
    const makeGapMarket = (at: string, mode: 'stale' | 'fresh'): IntradayMarketDataService => ({
      check: Effect.void,
      verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
      loadSnapshot: (query) =>
        Effect.sync(() => {
          if ((query.symbols?.length ?? 0) > 1) {
            contextLoads += 1
            requestedRangeEnds.push(query.rangeEndAt)
          }
          const snap = Effect.runSync(
            makeMarketService(sc.symbol, sc.entryAt, at, closes, lastClose - 0.01, lastClose + 0.01).loadSnapshot(
              query,
            ),
          )
          if (mode === 'stale' && (query.symbols?.length ?? 0) > 1) {
            return {
              ...snap,
              manifest: {
                ...snap.manifest,
                rangeEndAt: utcInstantFromEpochMillis(Date.parse(query.rangeEndAt) - 60_000),
              },
            } as typeof snap
          }
          return snap
        }),
    })
    let jevCalls = 0
    const makeClient = (at: string): JevClient['Service'] => ({
      evaluate: (rawRequest) =>
        Effect.sync(() => {
          jevCalls += 1
          const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
          const raw = makeRawAdviceResponse(request)
          const decoded = Result.getOrThrow(decodeJevResponse(request, raw))
          const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
          return {
            requestHash,
            responseHash,
            startedAt: at,
            completedAt: at,
            response: authenticateJevResponse(requestHash, responseHash, decoded),
          }
        }),
    })

    // 1. Stale rangeEndAt at 14:47:01Z triggers backoff (never marks 14:47:00Z against 14:46:00Z bars)
    const t0 = '2026-09-04T14:47:01.000Z'
    const o0 = sc.makeBracketOrders(t0)
    await runWithAdvice({
      sc,
      at: t0,
      orders: [o0.parent, o0.profit, o0.stop],
      marketData: makeGapMarket(t0, 'stale'),
      jevClient: makeClient(t0),
      adviceStore: adviceDb.store,
      cancels: [],
    })
    expect(contextLoads).toBe(1)
    expect(requestedRangeEnds).toEqual(['2026-09-04T14:47:00.000Z'])
    expect(jevCalls).toBe(0)

    // 2. Within backoff (14:47:03Z): 0 extra snapshot loads
    const tBackoff = utcInstantFromEpochMillis(Date.parse(t0) + 2_000)
    const oBackoff = sc.makeBracketOrders(tBackoff)
    await runWithAdvice({
      sc,
      at: tBackoff,
      orders: [oBackoff.parent, oBackoff.profit, oBackoff.stop],
      marketData: makeGapMarket(tBackoff, 'fresh'),
      jevClient: makeClient(tBackoff),
      adviceStore: adviceDb.store,
      cancels: [],
    })
    expect(contextLoads).toBe(1)
    expect(jevCalls).toBe(0)

    // 3. After retry backoff (+5s = 14:47:06Z): truthfully retries and dispatches EXIT on 14:47:00Z
    const tRetry = utcInstantFromEpochMillis(Date.parse(t0) + JEV_EXIT_ADVICE_EVIDENCE_GAP_RETRY_MS)
    const oRetry = sc.makeBracketOrders(tRetry)
    const cancels: string[] = []
    await runWithAdvice({
      sc,
      at: tRetry,
      orders: [oRetry.parent, oRetry.profit, oRetry.stop],
      marketData: makeGapMarket(tRetry, 'fresh'),
      jevClient: makeClient(tRetry),
      adviceStore: adviceDb.store,
      cancels,
    })
    expect(contextLoads).toBe(2)
    expect(jevCalls).toBe(1)
    expect(adviceDb.recorded[0]?.checkpointMinuteEndAt).toBe('2026-09-04T14:47:00.000Z')
    expect(cancels).toEqual([`${sc.protective[0]!.intent.intentId}:${oRetry.profit.brokerOrderId}`])

    // 4. Separate position at 14:47:00.500Z (decisionDelaySeconds=1) claims 14:46:00.000Z, never 14:47:00.000Z
    const boundaryDb = makeInMemoryExitAdviceStore()
    const boundaryRanges: string[] = []
    const tHalf = '2026-09-04T14:47:00.500Z'
    const oHalf = sc.makeBracketOrders(tHalf)
    const boundaryMarket: IntradayMarketDataService = {
      check: Effect.void,
      verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
      loadSnapshot: (query) =>
        Effect.sync(() => {
          if ((query.symbols?.length ?? 0) > 1) boundaryRanges.push(query.rangeEndAt)
          return Effect.runSync(
            makeMarketService(sc.symbol, sc.entryAt, tHalf, closes, lastClose - 0.01, lastClose + 0.01).loadSnapshot(
              query,
            ),
          )
        }),
    }
    await runWithAdvice({
      sc,
      at: tHalf,
      orders: [oHalf.parent, oHalf.profit, oHalf.stop],
      marketData: boundaryMarket,
      jevClient: makeClient(tHalf),
      adviceStore: boundaryDb.store,
      cancels: [],
    })
    expect(boundaryRanges).toEqual(['2026-09-04T14:46:00.000Z'])
    expect(boundaryDb.recorded[0]?.checkpointMinuteEndAt).toBe('2026-09-04T14:46:00.000Z')
  })

  test('retries incomplete held-symbol evidence instead of caching a partial window snapshot', async () => {
    const sc = await buildScenario({ accountId: 'v60-exit-advice-incomplete-held' })
    const entryPrice = Number(sc.entryMicros) / 1_000_000
    const closes = Array.from({ length: 16 }, (_, i) => entryPrice * (1 - i * 0.0003))
    const lastClose = closes.at(-1)!
    const adviceDb = makeInMemoryExitAdviceStore()
    let contextLoads = 0
    const makePartialMarket = (at: string, mode: 'incomplete' | 'complete'): IntradayMarketDataService => ({
      check: Effect.void,
      verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
      loadSnapshot: (query) =>
        Effect.sync(() => {
          if ((query.symbols?.length ?? 0) > 1) contextLoads += 1
          const snap = Effect.runSync(
            makeMarketService(sc.symbol, sc.entryAt, at, closes, lastClose - 0.01, lastClose + 0.01).loadSnapshot(
              query,
            ),
          )
          if (mode === 'incomplete' && (query.symbols?.length ?? 0) > 1) {
            // Matching rangeEndAt, but held symbol's 14:46:00Z completion bar is missing & marked not-ready.
            const bars = snap.bars.filter(
              (bar) => !(bar.symbol === sc.symbol && bar.eventAt === '2026-09-04T14:46:00.000Z'),
            )
            return {
              ...snap,
              bars,
              manifest: {
                ...snap.manifest,
                candidateExclusions: [
                  {
                    symbol: sc.symbol,
                    reason: 'not-ready' as const,
                    message: 'rolling window lacks 1 required minute bar',
                  },
                ],
              },
            } as typeof snap
          }
          return snap
        }),
    })
    let jevCalls = 0
    const makeClient = (at: string): JevClient['Service'] => ({
      evaluate: (rawRequest) =>
        Effect.sync(() => {
          jevCalls += 1
          const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
          const raw = makeRawAdviceResponse(request)
          const decoded = Result.getOrThrow(decodeJevResponse(request, raw))
          const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
          return {
            requestHash,
            responseHash,
            startedAt: at,
            completedAt: at,
            response: authenticateJevResponse(requestHash, responseHash, decoded),
          }
        }),
    })

    // 1. Incomplete held-symbol bars at 14:47:01Z must NOT cache the window
    const t0 = '2026-09-04T14:47:01.000Z'
    const o0 = sc.makeBracketOrders(t0)
    await runWithAdvice({
      sc,
      at: t0,
      orders: [o0.parent, o0.profit, o0.stop],
      marketData: makePartialMarket(t0, 'incomplete'),
      jevClient: makeClient(t0),
      adviceStore: adviceDb.store,
      cancels: [],
    })
    expect(contextLoads).toBe(1)
    expect(jevCalls).toBe(0)

    // 2. Within 5s backoff (14:47:03Z): 0 extra scans
    const tBackoff = utcInstantFromEpochMillis(Date.parse(t0) + 2_000)
    const oBackoff = sc.makeBracketOrders(tBackoff)
    await runWithAdvice({
      sc,
      at: tBackoff,
      orders: [oBackoff.parent, oBackoff.profit, oBackoff.stop],
      marketData: makePartialMarket(tBackoff, 'complete'),
      jevClient: makeClient(tBackoff),
      adviceStore: adviceDb.store,
      cancels: [],
    })
    expect(contextLoads).toBe(1)
    expect(jevCalls).toBe(0)

    // 3. After 5s backoff (14:47:06Z): truthfully retries, caches complete window, and dispatches EXIT
    const tRetry = utcInstantFromEpochMillis(Date.parse(t0) + JEV_EXIT_ADVICE_EVIDENCE_GAP_RETRY_MS)
    const oRetry = sc.makeBracketOrders(tRetry)
    const cancels: string[] = []
    await runWithAdvice({
      sc,
      at: tRetry,
      orders: [oRetry.parent, oRetry.profit, oRetry.stop],
      marketData: makePartialMarket(tRetry, 'complete'),
      jevClient: makeClient(tRetry),
      adviceStore: adviceDb.store,
      cancels,
    })
    expect(contextLoads).toBe(2)
    expect(jevCalls).toBe(1)
    expect(cancels).toEqual([`${sc.protective[0]!.intent.intentId}:${oRetry.profit.brokerOrderId}`])
  })
})
