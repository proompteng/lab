import { describe, expect, test } from 'bun:test'
import { Clock, Deferred, Effect, Fiber, Option, Redacted, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerEnvironment } from '../broker/identity'
import { retryableOperationalError } from '../errors'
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
import { IntradaySnapshotPurpose, type IntradayMarketDataService } from '../market-data/intraday/model'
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
  const actionStatusByRequestId = new Map<
    string,
    'PENDING' | 'PROTECTION_CANCEL_ACCEPTED' | 'CLOSING_INTENT_COMMITTED'
  >()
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
        const pendingRow =
          input.observedAt === undefined
            ? undefined
            : positionRows
                .filter(
                  (r) =>
                    r.action === 'EXIT' &&
                    r.facts !== undefined &&
                    r.subreason !== null &&
                    r.receipt.outcome.status === 'RECEIVED' &&
                    r.request.expiresAt > input.observedAt!,
                )
                .toSorted((a, b) => b.checkpointMinuteEndAt.localeCompare(a.checkpointMinuteEndAt))[0]
        return {
          evaluationCount: positionRows.length,
          latestCheckpointMinuteEndAt: latest ?? null,
          ...(pendingRow === undefined
            ? {}
            : {
                pendingExit: {
                  request: pendingRow.request,
                  receipt: pendingRow.receipt,
                  entryDecisionHash: pendingRow.entryDecisionHash,
                  checkpointMinuteEndAt: pendingRow.checkpointMinuteEndAt,
                  contextSnapshotId: pendingRow.contextSnapshotId ?? null,
                  facts: pendingRow.facts!,
                  factsHash: pendingRow.factsHash,
                  policyHash: pendingRow.policyHash,
                  subreason: pendingRow.subreason!,
                  actionStatus: actionStatusByRequestId.get(pendingRow.request.requestId) ?? 'PENDING',
                },
              }),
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
  return { store, recorded, claimedSlots, actionStatusByRequestId }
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
      const advice = target.evidence.trigger.advice
      expect(advice.decision.subreason).toBe('FAILED_THESIS')
      expect(advice.schemaVersion).toBe('bayn.jev-exit-advice.v1')
      if (advice.schemaVersion !== 'bayn.jev-exit-advice.v1') {
        throw new Error('Expected incumbent exit advice')
      }
      expect(
        Result.isSuccess(
          verifyJevExitAdviceTrigger({
            cycleId: sc.fx.cycle.identity.cycleId,
            entryDecisionHash: sc.document.contentHash,
            symbol: sc.symbol,
            positionSide: 'LONG',
            firstFillOccurredAt: sc.entryAt,
            exitObservedAt: target.observedAt,
            decisionDelaySeconds: sc.protocol.decisionDelaySeconds,
            inferenceValidityMs: sc.protocol.inferenceValidityMs,
            advice,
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

  const runMultiSymbolHoldScenario = async (
    checkAt: string,
    options?: {
      readonly recordOutcomeDelayMs?: number
      readonly adviceDb?: ReturnType<typeof makeInMemoryExitAdviceStore>
      readonly jevCallsRef?: { count: number }
    },
  ) => {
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

    const adviceDb = options?.adviceDb ?? makeInMemoryExitAdviceStore()
    const recordOutcomeDelayMs = options?.recordOutcomeDelayMs ?? 0
    const recordOutcomeStarted = Effect.runSync(Deferred.make<void>())
    const adviceStore: JevExitAdviceStore['Service'] =
      recordOutcomeDelayMs <= 0
        ? adviceDb.store
        : {
            ...adviceDb.store,
            recordOutcome: (input) =>
              Deferred.succeed(recordOutcomeStarted, undefined).pipe(
                Effect.andThen(Effect.sleep(recordOutcomeDelayMs)),
                Effect.andThen(adviceDb.store.recordOutcome(input)),
              ),
          }
    const consultedSymbols: string[] = []
    const cancels: string[] = []
    const canceledReasons: (JevExitReason | undefined)[] = []
    const budgets: (number | undefined)[] = []
    const jevClient: JevClient['Service'] = {
      evaluate: (rawRequest, budget) =>
        Effect.sync(() => {
          if (options?.jevCallsRef !== undefined) options.jevCallsRef.count += 1
          const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
          budgets.push(budget)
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
        const fiber = yield* advancePositionProtection({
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
        }).pipe(Effect.forkChild)
        if (recordOutcomeDelayMs > 0) {
          yield* Deferred.await(recordOutcomeStarted)
          yield* Effect.yieldNow
          yield* TestClock.adjust(recordOutcomeDelayMs)
        }
        return yield* Fiber.join(fiber)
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
        Effect.provideService(JevExitAdviceStore, adviceStore),
        Effect.provide(BaynFeatureFlagsStatic({ xenonTripleRisk: true })),
        Effect.provide(TestClock.layer()),
      ),
    )

    return {
      outcome,
      consultedSymbols,
      budgets,
      cancels,
      canceledReasons,
      recorded: adviceDb.recorded,
      nflxCancelKey: `${nflx.protective[0]!.intent.intentId}:${nflxOrders.profit.brokerOrderId}`,
      intcCancelKey: `${intcEntryIntent.intentId}:${intcProfit.brokerOrderId}`,
      contextLoads,
    }
  }

  test('one held symbol nearing MAXIMUM_HOLD does not block Jev consultation for another symbol', async () => {
    // At 16:57:05Z: INTC (119m hold, -30s buffer) ends at 16:58:30Z (85s left: >= 30s reserve, < 120s), NFLX ends at 17:58:30Z.
    const result = await runMultiSymbolHoldScenario('2026-09-04T16:57:05.000Z')
    expect(result.consultedSymbols).toEqual(['NFLX'])
    expect(result.cancels).toEqual([result.nflxCancelKey])
  })

  test('limits advisory inference to the time remaining before a sibling closing reserve', async () => {
    const result = await runMultiSymbolHoldScenario('2026-09-04T16:57:59.250Z')
    expect(result.consultedSymbols).toEqual(['NFLX'])
    expect(result.budgets).toEqual([750])
  })

  test.each(['16:58:10', '16:58:15'])('skips advisory work inside the sibling closing reserve at %s', async (time) => {
    const imminent = await runMultiSymbolHoldScenario(`2026-09-04T${time}.000Z`)
    expect(imminent.consultedSymbols).toEqual([])
    expect(imminent.cancels).toEqual([])
    expect(imminent.contextLoads).toBe(0)
    expect(imminent.outcome).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })
  })

  test('closes the due position immediately even with another position eligible for advice', async () => {
    // At 16:58:30Z: INTC MAXIMUM_HOLD is due now -> cancels INTC immediately without consulting Jev.
    const dueNow = await runMultiSymbolHoldScenario('2026-09-04T16:58:30.000Z')
    expect(dueNow.consultedSymbols).toEqual([])
    expect(dueNow.contextLoads).toBe(0)
    expect(dueNow.cancels).toEqual([dueNow.intcCancelKey])
    expect(dueNow.canceledReasons).toEqual([JevExitReason.MaximumHold])
  })

  test('Regression 1: preserves EXIT receipt when recordOutcome overruns INTC reserve by 500ms without cancelling NFLX', async () => {
    const adviceDb = makeInMemoryExitAdviceStore()
    const jevCallsRef = { count: 0 }
    // At 16:57:59.250Z, NFLX has 750 ms before INTC's 30s reserve (16:58:00.000Z).
    // Delaying recordOutcome by 1,250 ms finishes at 16:58:00.500Z (29,500 ms before INTC deadline).
    const delayed = await runMultiSymbolHoldScenario('2026-09-04T16:57:59.250Z', {
      recordOutcomeDelayMs: 1_250,
      adviceDb,
      jevCallsRef,
    })
    expect(jevCallsRef.count).toBe(1)
    expect(delayed.budgets).toEqual([750])
    expect(delayed.recorded.length).toBe(1)
    expect(delayed.recorded[0]?.action).toBe('EXIT')
    expect(delayed.recorded[0]?.facts).toBeDefined()
    expect(delayed.cancels).toEqual([])
    expect(delayed.outcome).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })

    // Fresh pass at 16:58:00.500Z skips optional advice inside INTC's reserve.
    const freshPass = await runMultiSymbolHoldScenario('2026-09-04T16:58:00.500Z', { adviceDb, jevCallsRef })
    expect(jevCallsRef.count).toBe(1)
    expect(freshPass.cancels).toEqual([])

    // At 16:58:30.000Z mandatory instant, INTC wins.
    const mandatory = await runMultiSymbolHoldScenario('2026-09-04T16:58:30.000Z', { adviceDb, jevCallsRef })
    expect(jevCallsRef.count).toBe(1)
    expect(mandatory.cancels).toEqual([mandatory.intcCancelKey])
    expect(mandatory.canceledReasons).toEqual([JevExitReason.MaximumHold])
  })

  test.each([
    { delayMs: 749, expectedCancel: true },
    { delayMs: 750, expectedCancel: false },
    { delayMs: 751, expectedCancel: false },
  ])(
    'reserve boundary around recordOutcome delay=$delayMs ms cancels=$expectedCancel',
    async ({ delayMs, expectedCancel }) => {
      const result = await runMultiSymbolHoldScenario('2026-09-04T16:57:59.250Z', {
        recordOutcomeDelayMs: delayMs,
      })
      expect(result.recorded.length).toBe(1)
      expect(result.recorded[0]?.action).toBe('EXIT')
      expect(result.cancels).toEqual(expectedCancel ? [result.nflxCancelKey] : [])
    },
  )

  test('Regression 2: recovers and reprices recorded EXIT 1s after failed liquidation refresh before cooldown suppresses inference', async () => {
    const sc = await buildScenario({ accountId: 'v60-exit-advice-reprice-recovery' })
    const entryPrice = Number(sc.entryMicros) / 1_000_000
    const closes = Array.from({ length: 16 }, (_, i) => entryPrice * (1 - i * 0.0003))
    const lastClose = closes.at(-1)!
    const t0 = sc.checkAt
    const t1 = utcInstantFromEpochMillis(Date.parse(t0) + 1_000)
    const adviceDb = makeInMemoryExitAdviceStore()
    let calls = 0
    const jevClient: JevClient['Service'] = {
      evaluate: (rawRequest) =>
        Effect.sync(() => {
          calls += 1
          const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
          const raw = makeRawAdviceResponse(request)
          const decoded = Result.getOrThrow(decodeJevResponse(request, raw))
          const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
          return {
            requestHash,
            responseHash,
            startedAt: t0,
            completedAt: t0,
            response: authenticateJevResponse(requestHash, responseHash, decoded),
          }
        }),
    }
    const baseMd0 = makeMarketService(sc.symbol, sc.entryAt, t0, closes, lastClose - 0.01, lastClose + 0.01)
    const failLiquidationMd: IntradayMarketDataService = {
      ...baseMd0,
      loadSnapshot: (query) =>
        query.purpose === IntradaySnapshotPurpose.Liquidation && adviceDb.recorded.length > 0
          ? Effect.fail(
              retryableOperationalError({
                component: 'market-data',
                operation: 'load-liquidation',
                message: 'transient liquidation snapshot outage',
              }),
            )
          : baseMd0.loadSnapshot(query),
    }

    // Pass 1: Jev returns EXIT and persists it, then liquidation quote refresh fails.
    const orders0 = sc.makeBracketOrders(t0)
    const cancels0: string[] = []
    await runWithAdvice({
      sc,
      at: t0,
      orders: [orders0.parent, orders0.profit, orders0.stop],
      marketData: failLiquidationMd,
      jevClient,
      adviceStore: adviceDb.store,
      cancels: cancels0,
    })
    expect(calls).toBe(1)
    expect(adviceDb.recorded.length).toBe(1)
    expect(adviceDb.recorded[0]?.action).toBe('EXIT')
    expect(cancels0).toEqual([])

    // Pass 2: 1s later quotes are restored with identical position -> recovers and cancels once without calling Jev again.
    const orders1 = sc.makeBracketOrders(t1)
    const cancels1: string[] = []
    const targets1: (JevExitTarget | undefined)[] = []
    const md1 = makeMarketService(sc.symbol, sc.entryAt, t1, closes, lastClose - 0.01, lastClose + 0.01)
    await runWithAdvice({
      sc,
      at: t1,
      orders: [orders1.parent, orders1.profit, orders1.stop],
      marketData: md1,
      jevClient,
      adviceStore: adviceDb.store,
      cancels: cancels1,
      canceledTargets: targets1,
    })
    expect(calls).toBe(1)
    expect(adviceDb.recorded.length).toBe(1)
    expect(cancels1.length).toBe(1)
    expect(targets1[0]?.reason).toBe(JevExitReason.JevExitAdvice)

    // Pass 3: after broker cancel is accepted, does not re-cancel or re-call Jev.
    adviceDb.actionStatusByRequestId.set(adviceDb.recorded[0]!.request.requestId, 'PROTECTION_CANCEL_ACCEPTED')
    const cancels2: string[] = []
    const pass3 = await runWithAdvice({
      sc,
      at: utcInstantFromEpochMillis(Date.parse(t1) + 500),
      orders: [orders1.parent, orders1.profit, orders1.stop],
      marketData: makeMarketService(
        sc.symbol,
        sc.entryAt,
        utcInstantFromEpochMillis(Date.parse(t1) + 500),
        closes,
        lastClose - 0.01,
        lastClose + 0.01,
      ),
      jevClient,
      adviceStore: adviceDb.store,
      cancels: cancels2,
    })
    expect(calls).toBe(1)
    expect(cancels2).toEqual([])
    expect(pass3).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'PROTECTION_PUBLICATION_PENDING' } })
  })

  test('crash injection matrix: after claim, after response before persist, and after persistence', async () => {
    const sc = await buildScenario({ accountId: 'v60-exit-advice-crash-matrix' })
    const entryPrice = Number(sc.entryMicros) / 1_000_000
    const closes = Array.from({ length: 16 }, (_, i) => entryPrice * (1 - i * 0.0003))
    const lastClose = closes.at(-1)!
    const t0 = sc.checkAt
    const t1 = utcInstantFromEpochMillis(Date.parse(t0) + 1_000)
    const orders0 = sc.makeBracketOrders(t0)
    const orders1 = sc.makeBracketOrders(t1)
    const md0 = makeMarketService(sc.symbol, sc.entryAt, t0, closes, lastClose - 0.01, lastClose + 0.01)
    const md1 = makeMarketService(sc.symbol, sc.entryAt, t1, closes, lastClose - 0.01, lastClose + 0.01)

    // 1. Crash after claim (before Jev response): slot stays claimed -> no duplicate Jev call on restart.
    const claimedOnly = makeInMemoryExitAdviceStore()
    let callsClaim = 0
    await runWithAdvice({
      sc,
      at: t0,
      orders: [orders0.parent, orders0.profit, orders0.stop],
      marketData: md0,
      jevClient: {
        evaluate: () => {
          callsClaim += 1
          return Effect.fail(new JevError({ failure: JevFailure.Timeout, message: 'simulated crash' }))
        },
      },
      adviceStore: claimedOnly.store,
      cancels: [],
    })
    const cancelsAfterClaim: string[] = []
    await runWithAdvice({
      sc,
      at: t1,
      orders: [orders1.parent, orders1.profit, orders1.stop],
      marketData: md1,
      jevClient: {
        evaluate: () => {
          callsClaim += 1
          return Effect.die(new Error('must not repeat claimed slot'))
        },
      },
      adviceStore: claimedOnly.store,
      cancels: cancelsAfterClaim,
    })
    expect(callsClaim).toBe(1)
    expect(cancelsAfterClaim).toEqual([])

    // 2. Crash after response before persistence: no unauthorized cancel, slot stays claimed.
    const lostPersist = makeInMemoryExitAdviceStore()
    const failingPersistStore: JevExitAdviceStore['Service'] = {
      ...lostPersist.store,
      recordOutcome: () => Effect.fail(new Error('simulated crash before commit') as never),
    }
    let callsLost = 0
    const cancelsLost: string[] = []
    await runWithAdvice({
      sc,
      at: t0,
      orders: [orders0.parent, orders0.profit, orders0.stop],
      marketData: md0,
      jevClient: {
        evaluate: (rawRequest) =>
          Effect.sync(() => {
            callsLost += 1
            const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
            const raw = makeRawAdviceResponse(request)
            const decoded = Result.getOrThrow(decodeJevResponse(request, raw))
            const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
            return {
              requestHash,
              responseHash,
              startedAt: t0,
              completedAt: t0,
              response: authenticateJevResponse(requestHash, responseHash, decoded),
            }
          }),
      },
      adviceStore: failingPersistStore,
      cancels: cancelsLost,
    })
    expect(callsLost).toBe(1)
    expect(lostPersist.recorded.length).toBe(0)
    expect(cancelsLost).toEqual([])
  })

  test('once protection release has started, follows ProtectionReleased even after advice expiry and inside optional reserve', async () => {
    const sc = await buildScenario({ accountId: 'v60-exit-advice-post-release' })
    const entryPrice = Number(sc.entryMicros) / 1_000_000
    const closes = Array.from({ length: 16 }, (_, i) => entryPrice * (1 - i * 0.0003))
    const lastClose = closes.at(-1)!
    const releaseAt = utcInstantFromEpochMillis(Date.parse(sc.checkAt) + 15_000)
    const afterExpiry = utcInstantFromEpochMillis(Date.parse(sc.checkAt) + 20_000)
    const orders = sc.makeBracketOrders(afterExpiry)
    const recon = sc.makeRecon(afterExpiry, [orders.parent, orders.profit, orders.stop])
    const basePortfolio = sc.makePortfolio(recon)
    const releasedPortfolio = { ...basePortfolio, exitRequestedAt: releaseAt }
    const adviceDb = makeInMemoryExitAdviceStore()
    const cancels: string[] = []
    const canceledReasons: (JevExitReason | undefined)[] = []
    let jevCalls = 0
    const md = makeMarketService(sc.symbol, sc.entryAt, afterExpiry, closes, lastClose - 0.01, lastClose + 0.01)

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(afterExpiry))
        return yield* advancePositionProtection({
          input: {
            accountId: sc.fx.accountId,
            authorityGenerationHash: sc.fx.generationHash,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
            intradayMarketData: md,
          },
          cycle: sc.fx.cycle,
          document: sc.document,
          policy: sc.v8Policy,
          protocol: sc.protocol,
          reconciliation: recon as unknown as ReconciliationPassResult,
          capability: {
            _tag: 'Mutation',
            executionProgram: {
              ...sandboxExecutionProgram(sc.fx.generationHash),
              cancelProtectionOrder: (intentId, brokerOrderId, exitTarget) =>
                Effect.sync(() => {
                  cancels.push(`${intentId}:${brokerOrderId}`)
                  canceledReasons.push(exitTarget?.reason)
                  return {
                    _tag: 'Accepted' as const,
                    phase: 'Fresh' as const,
                    receipt: {
                      command: { intentId, brokerOrderId, accountId: sc.fx.accountId, requestedAt: afterExpiry },
                      requestHash: 'f'.repeat(64),
                      evidence: {
                        requestId: 'cancel-released',
                        status: 204,
                        contentHash: 'c'.repeat(64),
                        observedAt: afterExpiry,
                      },
                    },
                  }
                }),
            },
          },
          closeDue: false,
          closeExpiresAt: utcInstantFromEpochMillis(Date.parse(afterExpiry) + 15_000),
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
                updatedAt: afterExpiry,
              },
              deduplicated: false,
            }),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: () => Effect.succeed(releasedPortfolio) }),
        Effect.provideService(JevClient, {
          evaluate: () => {
            jevCalls += 1
            return Effect.die(new Error('must not consult Jev once protection release has started'))
          },
        }),
        Effect.provideService(JevExitAdviceStore, adviceDb.store),
        Effect.provide(BaynFeatureFlagsStatic({ xenonTripleRisk: true })),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(jevCalls).toBe(0)
    expect(cancels.length).toBe(1)
    expect(canceledReasons).toEqual([JevExitReason.ProtectionReleased])
  })

  test('repeated multi-position passes suppress repeat scans for non-actionable symbol while keeping mandatory close independent', async () => {
    const nflx = await buildScenario({
      accountId: 'v60-exit-advice-multi-cache',
      symbol: 'NFLX',
      entryPriceMicros: 250_000_000n,
    })
    const intcMicros = 50_000_000n
    const intcStopMicros = priceWithBps(intcMicros, -150)
    const intcStopLimitMicros = priceWithBps(intcStopMicros, -20)
    const intcTpMicros = priceWithBps(intcMicros, v58SafetyTakeProfitBps)
    const entryAt = '2026-09-04T15:00:00.000Z'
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
      intentId: 'd'.repeat(64),
      clientOrderId: 'intc-cache-client',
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
        updatedAt: entryAt,
      },
    ]

    const nflxEntry = Number(nflx.entryMicros) / 1_000_000
    const intcEntry = Number(intcMicros) / 1_000_000
    // INTC stays modest +12bp gross (~10bp net -> qualifies >=6bp mark check, no 30bp peak -> NEUTRAL);
    // NFLX drifts mildly negative (FAILED_TRADE).
    const intcPx = intcEntry * 1.0012
    const nflxCloses = Array.from({ length: 20 }, (_, i) => nflxEntry * (1 - i * 0.0003))
    const nflxLast = nflxCloses.at(-1)!
    const basketReads: string[] = []
    const adviceDb = makeInMemoryExitAdviceStore()
    let jevCalls = 0

    const runPass = async (at: string) => {
      const nflxOrders = nflx.makeBracketOrders(at)
      const intcParent: Order = {
        ...nflxOrders.parent,
        brokerOrderId: 'intc-cache-parent',
        clientOrderId: intcEntryIntent.clientOrderId,
        intentId: intcEntryIntent.intentId,
        symbol: 'INTC',
        limitPriceMicros: intcMicros.toString(),
      }
      const intcProfit: Order = {
        ...nflxOrders.profit,
        brokerOrderId: 'intc-cache-tp',
        clientOrderId: `${intcEntryIntent.clientOrderId}-tp`,
        intentId: intcEntryIntent.intentId,
        parentBrokerOrderId: intcParent.brokerOrderId,
        symbol: 'INTC',
        limitPriceMicros: intcTpMicros.toString(),
      }
      const intcStop: Order = {
        ...nflxOrders.stop,
        brokerOrderId: 'intc-cache-sl',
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
        makePositionRecord(nflx.fx.accountId, 'NFLX', 100, nflx.entryMicros, at),
        makePositionRecord(nflx.fx.accountId, 'INTC', 100, intcMicros, at),
      ]
      const base = nflx.fx.makeRecon(at, positions, allOrders)
      const account = {
        ...base.brokerState.account,
        equityMicros: '93514660000',
        buyingPowerMicros: '374058640000',
        observedAt: at,
      }
      const hash = Result.getOrThrow(
        reconciledStateHash({
          account,
          positions,
          positionsObservedAt: at,
          orders: allOrders,
          ordersObservedAt: at,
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
          authority: { ...base.riskContext.authority!, kill: KillState.Clear, updatedAt: at },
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
              fillId: 'intc-cache-fill',
              brokerOrderId: intcParent.brokerOrderId,
              clientOrderId: intcEntryIntent.clientOrderId,
              intentId: intcEntryIntent.intentId,
              symbol: 'INTC',
              side: intcEntryIntent.side,
              quantityAtoms: sh(100).toString(),
              priceAtoms: (intcMicros * 1_000n).toString(),
              feeMicros: '0',
              occurredAt: entryAt,
            },
            {
              schemaVersion: 'bayn.fill.v2',
              accountId: nflx.fx.accountId,
              fillId: 'nflx-cache-fill',
              brokerOrderId: nflxOrders.parent.brokerOrderId,
              clientOrderId: nflx.protective[0]!.intent.clientOrderId,
              intentId: nflx.protective[0]!.intent.intentId,
              symbol: 'NFLX',
              side: nflx.protective[0]!.intent.side,
              quantityAtoms: sh(100).toString(),
              priceAtoms: (nflx.entryMicros * 1_000n).toString(),
              feeMicros: '0',
              occurredAt: entryAt,
            },
          ],
          entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
          protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
        }),
      )
      if (portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')

      const marketData: IntradayMarketDataService = {
        check: Effect.void,
        verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
        loadSnapshot: (query) =>
          Effect.sync(() => {
            if (query.purpose === undefined) basketReads.push(query.observedAt)
            const raw = makeIntradayMomentumTestSnapshot(v60, { ...query, archiveWatermarks: [] }, { NFLX: 0, INTC: 0 })
            const startMs = Math.floor(Date.parse(entryAt) / 60_000) * 60_000
            const bars = raw.bars.map((bar) => {
              if (bar.symbol === 'NFLX') {
                const idx = Math.floor((Date.parse(bar.eventAt) - startMs) / 60_000)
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
                  open: intcPx,
                  high: intcPx + 0.01,
                  low: intcPx - 0.01,
                  close: intcPx,
                  volume: 1000,
                  vwap: intcPx,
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
                  eventAt: query.observedAt,
                  ingestedAt: query.observedAt,
                }
              }
              if (q.symbol === 'INTC') {
                return {
                  ...q,
                  feed: 'iex' as const,
                  bidPrice: intcPx - 0.01,
                  askPrice: intcPx + 0.01,
                  bidSize: 500,
                  askSize: 500,
                  eventAt: query.observedAt,
                  ingestedAt: query.observedAt,
                }
              }
              return q
            })
            return streamingFixtureFromRaw({ ...raw, bars, quotes }, query).snapshot
          }),
      }
      return { marketData, portfolio, recon }
    }

    const sharedMd = (await runPass('2026-09-04T15:17:05.000Z')).marketData
    const execPass = async (at: string, closeDue = false) => {
      const built = await runPass(at)
      const cancels: string[] = []
      const res = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(at))
          return yield* advancePositionProtection({
            input: {
              accountId: nflx.fx.accountId,
              authorityGenerationHash: nflx.fx.generationHash,
              brokerEnvironment: BrokerEnvironment.Sandbox,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
              intradayMarketData: sharedMd,
            },
            cycle: nflx.fx.cycle,
            document: multiDoc,
            policy: nflx.v8Policy,
            protocol: nflx.protocol,
            reconciliation: built.recon as unknown as ReconciliationPassResult,
            capability: {
              _tag: 'Mutation',
              executionProgram: {
                ...sandboxExecutionProgram(nflx.fx.generationHash),
                cancelProtectionOrder: (intentId, brokerOrderId) =>
                  Effect.sync(() => {
                    cancels.push(`${intentId}:${brokerOrderId}`)
                    return {
                      _tag: 'Accepted' as const,
                      phase: 'Fresh' as const,
                      receipt: {
                        command: { intentId, brokerOrderId, accountId: nflx.fx.accountId, requestedAt: at },
                        requestHash: 'f'.repeat(64),
                        evidence: { requestId: 'cancel', status: 204, contentHash: 'c'.repeat(64), observedAt: at },
                      },
                    }
                  }),
              },
            },
            closeDue,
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
                  updatedAt: at,
                },
                deduplicated: false,
              }),
          }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          Effect.provideService(JevPositionStore, { read: () => Effect.succeed(built.portfolio) }),
          Effect.provideService(JevClient, {
            evaluate: (rawRequest) =>
              Effect.sync(() => {
                jevCalls += 1
                const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
                const raw = makeRawAdviceResponse(request, {
                  thesisIntact: 0.7,
                  adverseReversalConfirmed: 0.2,
                  continuationLikely: 0.7,
                  regime: {
                    favorable_continuation: 0.6,
                    orderly_pullback: 0.2,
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
          }),
          Effect.provideService(JevExitAdviceStore, adviceDb.store),
          Effect.provide(BaynFeatureFlagsStatic({ xenonTripleRisk: true })),
          Effect.provide(TestClock.layer()),
        ),
      )
      return { res, cancels }
    }

    // One completed cut covers INTC (non-actionable) and NFLX (HOLD).
    await execPass('2026-09-04T15:17:05.000Z')
    expect(jevCalls).toBe(1)
    expect(basketReads).toEqual(['2026-09-04T15:17:05.000Z'])

    // Subsequent passes in the same minute: INTC cached (0 scans), NFLX on cooldown (0 scans).
    await execPass('2026-09-04T15:17:15.000Z')
    await execPass('2026-09-04T15:17:25.000Z')
    expect(jevCalls).toBe(1)
    expect(basketReads).toEqual(['2026-09-04T15:17:05.000Z'])

    // Mandatory closeDue remains completely independent and cancels both held symbols concurrently without Jev call.
    const closing = await execPass('2026-09-04T15:17:35.000Z', true)
    expect(closing.cancels.length).toBe(2)
    expect(jevCalls).toBe(1)
  })

  const runExitPair = async (
    intcZone: 'FAILED_TRADE' | 'SUSTAINED_WINNER',
    delayMs: number,
    urgentIntc?: 'EXIT' | 'HOLD',
  ) => {
    const nflx = await buildScenario({
      accountId: 'v60-exit-advice-shared-snap',
      symbol: 'NFLX',
      entryPriceMicros: 250_000_000n,
    })
    const intcMicros = 50_000_000n
    const intcStopMicros = priceWithBps(intcMicros, -150)
    const intcStopLimitMicros = priceWithBps(intcStopMicros, -20)
    const intcTpMicros = priceWithBps(intcMicros, v58SafetyTakeProfitBps)
    const entryAt = '2026-09-04T16:00:00.000Z'
    const checkAt = '2026-09-04T16:58:10.000Z'
    // The NFLX quote is still actionable, but waiting out PostgreSQL's full history timeout would age it out.
    const nflxQuoteAt = delayMs && !urgentIntc ? '2026-09-04T16:58:05.000Z' : checkAt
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
      intentId: 'd'.repeat(64),
      clientOrderId: 'intc-shared-client',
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
        updatedAt: entryAt,
      },
    ]
    const nflxOrders = nflx.makeBracketOrders(checkAt)
    const intcParent: Order = {
      ...nflxOrders.parent,
      brokerOrderId: 'intc-shared-parent',
      clientOrderId: intcEntryIntent.clientOrderId,
      intentId: intcEntryIntent.intentId,
      symbol: 'INTC',
      limitPriceMicros: intcMicros.toString(),
    }
    const intcProfit: Order = {
      ...nflxOrders.profit,
      brokerOrderId: 'intc-shared-tp',
      clientOrderId: `${intcEntryIntent.clientOrderId}-tp`,
      intentId: intcEntryIntent.intentId,
      parentBrokerOrderId: intcParent.brokerOrderId,
      symbol: 'INTC',
      limitPriceMicros: intcTpMicros.toString(),
    }
    const intcStop: Order = {
      ...nflxOrders.stop,
      brokerOrderId: 'intc-shared-sl',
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
            fillId: 'intc-shared-fill',
            brokerOrderId: intcParent.brokerOrderId,
            clientOrderId: intcEntryIntent.clientOrderId,
            intentId: intcEntryIntent.intentId,
            symbol: 'INTC',
            side: intcEntryIntent.side,
            quantityAtoms: sh(100).toString(),
            priceAtoms: (intcMicros * 1_000n).toString(),
            feeMicros: '0',
            occurredAt: entryAt,
          },
          {
            schemaVersion: 'bayn.fill.v2',
            accountId: nflx.fx.accountId,
            fillId: 'nflx-shared-fill',
            brokerOrderId: nflxOrders.parent.brokerOrderId,
            clientOrderId: nflx.protective[0]!.intent.clientOrderId,
            intentId: nflx.protective[0]!.intent.intentId,
            symbol: 'NFLX',
            side: nflx.protective[0]!.intent.side,
            quantityAtoms: sh(100).toString(),
            priceAtoms: (nflx.entryMicros * 1_000n).toString(),
            feeMicros: '0',
            occurredAt: entryAt,
          },
        ],
        entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
        protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
      }),
    )
    if (portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')

    const nflxEntry = Number(nflx.entryMicros) / 1_000_000
    const intcEntry = Number(intcMicros) / 1_000_000
    // A falling position loses 58 bps. The winner peaks at +50 bps and then gives back 25.
    const nflxCloses = Array.from({ length: 59 }, (_, i) => nflxEntry * (1 - i * 0.0001))
    const intcCloses = Array.from({ length: 59 }, (_, i) => {
      if (intcZone === 'FAILED_TRADE') return intcEntry * (1 - i * 0.0001)
      return i < 40 ? intcEntry * (1 + (i / 39) * 0.005) : intcEntry * (1 + 0.005 - ((i - 39) / 19) * 0.0025)
    })
    const nflxLast = nflxCloses.at(-1)!
    const intcLast = intcCloses.at(-1)!
    let contextSnapshotLoads = 0
    const marketData: IntradayMarketDataService = {
      check: Effect.void,
      verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
      loadSnapshot: (query) =>
        Effect.gen(function* () {
          if (query.purpose === undefined) {
            contextSnapshotLoads += 1
            // Allow both candidates to join the same in-flight snapshot.
            yield* Effect.yieldNow
          }
          const raw = makeIntradayMomentumTestSnapshot(v60, { ...query, archiveWatermarks: [] }, { NFLX: 0, INTC: 0 })
          const startMs = Math.floor(Date.parse(entryAt) / 60_000) * 60_000
          const bars = raw.bars.map((bar) => {
            const series = bar.symbol === 'NFLX' ? nflxCloses : bar.symbol === 'INTC' ? intcCloses : undefined
            if (series === undefined) return bar
            const idx = Math.floor((Date.parse(bar.eventAt) - startMs) / 60_000)
            if (idx < 0 || idx >= series.length) return bar
            const close = series[idx]!
            const open = idx === 0 ? close : series[idx - 1]!
            return {
              ...bar,
              open,
              high: Math.max(open, close) + 0.01,
              low: Math.min(open, close) - 0.01,
              close,
              volume: 1000,
              vwap: close,
            }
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
                eventAt: nflxQuoteAt,
                ingestedAt: checkAt,
              }
            }
            if (q.symbol === 'INTC') {
              return {
                ...q,
                feed: 'iex' as const,
                bidPrice: intcLast - 0.01,
                askPrice: intcLast + 0.01,
                bidSize: 500,
                askSize: 500,
                eventAt: urgentIntc ? '2026-09-04T16:58:03.000Z' : checkAt,
                ingestedAt: checkAt,
              }
            }
            return q
          })
          return streamingFixtureFromRaw({ ...raw, bars, quotes }, query).snapshot
        }),
    }

    const adviceDb = makeInMemoryExitAdviceStore()
    let activeHistoryReads = 0
    let maxConcurrentHistoryReads = 0
    const bothHistoryStarted = Effect.runSync(Deferred.make<void>())
    const concurrentStore: JevExitAdviceStore['Service'] = {
      ...adviceDb.store,
      readPositionHistory: (pos) =>
        Effect.gen(function* () {
          activeHistoryReads += 1
          maxConcurrentHistoryReads = Math.max(maxConcurrentHistoryReads, activeHistoryReads)
          if (activeHistoryReads >= 2) {
            yield* Deferred.succeed(bothHistoryStarted, undefined)
          } else {
            yield* Deferred.await(bothHistoryStarted)
          }
          if (pos.symbol === (urgentIntc ? 'NFLX' : 'INTC') && delayMs > 0) yield* Effect.sleep(delayMs)
          return yield* adviceDb.store.readPositionHistory(pos)
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              activeHistoryReads -= 1
            }),
          ),
        ),
    }

    const consultedSymbols: string[] = []
    const consultationDelays: number[] = []
    const cancels: string[] = []
    const jevClient: JevClient['Service'] = {
      evaluate: (rawRequest) =>
        Effect.gen(function* () {
          const evaluatedAt = new Date(yield* Clock.currentTimeMillis).toISOString()
          const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
          const sym = (request.state as { symbol: string }).symbol
          consultedSymbols.push(sym)
          consultationDelays.push(Date.parse(evaluatedAt) - Date.parse(checkAt))
          const raw =
            sym === 'INTC' && intcZone === 'FAILED_TRADE' && urgentIntc !== 'EXIT'
              ? makeRawAdviceResponse(request, {
                  regime: {
                    favorable_continuation: 0.75,
                    orderly_pullback: 0.15,
                    stalled_drift: 0.05,
                    adverse_reversal: 0.05,
                  },
                  thesisIntact: 0.85,
                  adverseReversalConfirmed: 0.1,
                  continuationLikely: 0.8,
                })
              : makeRawAdviceResponse(request)
          const decoded = Result.getOrThrow(decodeJevResponse(request, raw))
          const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
          return {
            requestHash,
            responseHash,
            startedAt: evaluatedAt,
            completedAt: evaluatedAt,
            response: authenticateJevResponse(requestHash, responseHash, decoded),
          }
        }),
    }

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(checkAt))
        const pass = yield* advancePositionProtection({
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
              cancelProtectionOrder: (intentId, brokerOrderId) =>
                Effect.sync(() => {
                  cancels.push(`${intentId}:${brokerOrderId}`)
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
        }).pipe(Effect.forkChild)
        yield* Deferred.await(bothHistoryStarted)
        // Let the ready position finish its shared snapshot before advancing the slow reader.
        yield* Effect.yieldNow
        if (delayMs > 0) yield* TestClock.adjust(delayMs)
        return yield* Fiber.join(pass)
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
        Effect.provideService(JevExitAdviceStore, concurrentStore),
        Effect.provide(BaynFeatureFlagsStatic({ xenonTripleRisk: true })),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(maxConcurrentHistoryReads).toBe(2)
    expect(activeHistoryReads).toBe(0)
    expect(contextSnapshotLoads).toBe(1)
    expect(adviceDb.claimedSlots.size).toBe(consultedSymbols.length)
    expect(cancels).toEqual([
      urgentIntc === 'EXIT'
        ? `${intcEntryIntent.intentId}:${intcProfit.brokerOrderId}`
        : `${nflx.protective[0]!.intent.intentId}:${nflxOrders.profit.brokerOrderId}`,
    ])
    return { consultedSymbols, consultationDelays }
  }

  test('reuses one shared observation snapshot across multiple qualifying exit-advice positions in a single pass', async () => {
    const { consultedSymbols } = await runExitPair('FAILED_TRADE', 0)
    expect(consultedSymbols).toEqual(['INTC', 'NFLX'])
  })

  test.each([0, 5_000])('prioritizes failed NFLX over INTC with %i ms sibling history delay', async (delayMs) => {
    const { consultedSymbols, consultationDelays } = await runExitPair('SUSTAINED_WINNER', delayMs)
    expect(consultedSymbols).toEqual(['NFLX'])
    expect(consultationDelays[0]).toBeLessThan(1000)
  })

  test.each([0, 500, 501, 750, 5_000])(
    'uses the deeper INTC loss before its quote runs out with a %i ms NFLX delay',
    async (delayMs) => {
      // A seven-second-old quote leaves only 500 ms above the broker reserve and minimum inference budget.
      const { consultedSymbols, consultationDelays } = await runExitPair('FAILED_TRADE', delayMs, 'EXIT')
      expect(consultedSymbols).toEqual(['INTC'])
      expect(consultationDelays).toEqual([0])
    },
  )

  test('keeps the second read available when an urgent INTC consultation returns HOLD', async () => {
    const { consultedSymbols, consultationDelays } = await runExitPair('FAILED_TRADE', 501, 'HOLD')
    expect(consultedSymbols).toEqual(['INTC', 'NFLX'])
    expect(consultationDelays).toEqual([0, 501])
  })
})
