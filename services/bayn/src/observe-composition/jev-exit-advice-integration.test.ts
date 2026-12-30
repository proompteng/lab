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
  const recorded: JevExitAdviceStoreRecordOutcomeInput[] = []
  const store: JevExitAdviceStore['Service'] = {
    readPositionHistory: (input): Effect.Effect<JevExitAdvicePositionHistory> =>
      Effect.sync(() => {
        const positionRows = recorded.filter(
          (r) =>
            r.request.cycleId === input.cycleId &&
            r.entryDecisionHash === input.entryDecisionHash &&
            r.request.symbol === input.symbol,
        )
        const latest = positionRows
          .map((r) => r.checkpointMinuteEndAt)
          .toSorted()
          .at(-1)
        return {
          evaluationCount: positionRows.length,
          latestCheckpointMinuteEndAt: latest ?? null,
        }
      }),
    claimRequest: (input) =>
      Effect.sync(() => {
        const slotKey = `${input.request.cycleId}:${input.entryDecisionHash}:${input.request.symbol}:${input.checkpointMinuteEndAt}`
        if (claimedSlots.has(slotKey)) return 'DUPLICATE' as const
        claimedSlots.add(slotKey)
        return 'CLAIMED' as const
      }),
    recordOutcome: (input) =>
      Effect.sync(() => {
        recorded.push(input)
      }),
  }
  return { store, recorded, claimedSlots }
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
})
