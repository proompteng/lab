import { describe, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { OrderSide as BrokerOrderSide, OrderStatus as BrokerOrderStatus } from '../broker/alpaca/model'
import { BrokerEnvironment } from '../broker/identity'
import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { CycleState } from '../cycle/model'
import { makeInitialCycle } from '../cycle/store/decisions'
import { DecisionConstruction } from '../decision-construction'
import { Authority, KillState, OrderStatus, OrderType, RiskOutcome } from '../execution/contracts'
import { legacyAuthorityStateSchemaVersion } from '../execution/legacy-wire'
import { heldBracketRisk } from '../execution/mutation-authority/bracket-risk'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { defaultBaynFeatureFlags, resolveBaynFeatureFlagsOverride, type BaynFeatureFlags } from '../feature-flags'
import { canonicalHashV1Result } from '../hash'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { regularEquitySessions } from '../market-hours'
import { buildCompiledCycleDecision } from '../observe-composition/decision-builder'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { normalizeSnapshot } from '../reconciliation/broker-normalization'
import { normalizationFixture } from '../reconciliation/broker-normalization.test-support'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { decodeExecutionDecisionDocument } from '../shadow-decision-contract'
import { makeJevStrategyRuntime } from '../strategy'
import { calculateSessionFees } from '../strategy/execution-model/fees'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import {
  planXenonProtectiveBracket,
  usdToMicros,
  type XenonPlannedEnterOrder,
} from '../strategy/xenon-intraday-core/signals'
import { provenance } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } from './batch'
import { decideJevEntry } from './decision'
import { entryCapacity } from './entry-capacity'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { jevExitLimitValue } from './liquidation-economics'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { portfolioRiskPolicyHash } from './portfolio-risk-allocator'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60Identity,
} from './protocol'
import { v59EquityPolicyHash, v60EquityPolicyHash } from './protocol-schema'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { compileJevEntry, jevPricingQuery } from './runtime'
import { shortCoverCostMicros } from './short-entry'
import { prepareJevTradingSignalBatch } from './trading-signals'
import { v60PortfolioRiskPolicy } from './v47-equity-policy'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'
import { selectFundedXenonBasket } from './xenon-basket'
import { fundXenonEntry, type FundedXenonEntry } from './xenon-orders'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'

const PAPER_ACCOUNT_EQUITY_MICROS = '93005280000'
const PAPER_ACCOUNT_BP_MICROS = '372021120000'
const TRIPLE_RISK_FLAGS: BaynFeatureFlags = resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true })

const PER_ORDER_1X_MICROS = (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 70n) / 10_000n // 651_036_960n
const PER_ORDER_3X_MICROS = (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 210n) / 10_000n // 1_953_110_880n
const OPEN_RISK_1X_MICROS = (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 375n) / 10_000n // 3_487_698_000n
const OPEN_RISK_3X_MICROS = (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 1_125n) / 10_000n // 10_463_094_000n

const conservativeLossOf = (funded: FundedXenonEntry): bigint =>
  'collateralMicros' in funded.exitPlan
    ? -BigInt(funded.exitPlan.estimatedStopPnlMicros)
    : BigInt(funded.exitPlan.acquisitionCostMicros) - BigInt(funded.exitPlan.estimatedStopNetMicros)

const entryPriceOf = (funded: FundedXenonEntry): bigint =>
  BigInt(
    'minimumEntryPriceMicros' in funded.exitPlan.levels
      ? funded.exitPlan.levels.minimumEntryPriceMicros
      : funded.exitPlan.levels.maximumEntryPriceMicros,
  )

const sharesOf = (funded: FundedXenonEntry): bigint => BigInt(funded.exitPlan.maximumQuantityAtoms) / quantityScale

const requiredBpOf = (funded: FundedXenonEntry): bigint => {
  const shares = sharesOf(funded)
  const entry = entryPriceOf(funded)
  const notional = shares * entry
  if ('collateralMicros' in funded.exitPlan) {
    const sellFees = notional - BigInt(funded.exitPlan.saleNetProceedsMicros)
    return BigInt(funded.exitPlan.collateralMicros) + (sellFees > 0n ? sellFees : 0n)
  }
  return BigInt(funded.exitPlan.acquisitionCostMicros)
}

interface HeldSpec {
  readonly symbol: string
  readonly quantityAtoms: string
  readonly marketPriceMicros: string
  readonly averageEntryPriceMicros?: string
  readonly stopPriceMicros: string
  readonly stopLimitPriceMicros: string
  readonly profitLimitPriceMicros: string
  readonly stopOrderStatus?: BrokerOrderStatus
}

interface StopBudgetFixtureOptions {
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly minute?: number
  readonly equityMicros?: string
  readonly buyingPowerMicros?: string
  readonly shortAllowed?: boolean
  readonly decliningP2?: boolean
  readonly priceUsd?: number
  readonly originPriceUsd?: number
  readonly barVolume?: number
  readonly spreadHalfUsd?: number
  readonly held?: readonly HeldSpec[]
  readonly overrideStopOrder?: (order: Record<string, unknown>, idx: number) => Record<string, unknown>
}

const makeFixture = (options?: StopBudgetFixtureOptions) => {
  const document = options?.protocolDocument ?? candidateJevProtocolV60Document
  const minute = options?.minute ?? 180
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const equityMicros = options?.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const buyingPowerMicros = options?.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS
  const shortAllowed = options?.shortAllowed ?? true
  const decliningP2 = options?.decliningP2 ?? false
  const priceUsd = options?.priceUsd ?? 100
  const originPriceUsd = options?.originPriceUsd ?? priceUsd
  const spreadHalfUsd = options?.spreadHalfUsd ?? 0.02
  const held = options?.held ?? []

  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId

  const positions = held
    .map((p) => {
      const qty = BigInt(p.quantityAtoms)
      const price = BigInt(p.marketPriceMicros)
      const avgEntry = BigInt(p.averageEntryPriceMicros ?? p.marketPriceMicros)
      const mv = (qty * price) / quantityScale
      const costBasis = (qty * avgEntry) / quantityScale
      const unrealizedPnl = (qty * (price - avgEntry)) / quantityScale
      return {
        schemaVersion: 'bayn.position.v2' as const,
        accountId,
        symbol: p.symbol,
        quantityAtoms: p.quantityAtoms,
        averageEntryPriceMicros: avgEntry.toString(),
        costBasisMicros: costBasis.toString(),
        marketPriceMicros: p.marketPriceMicros,
        marketValueMicros: mv.toString(),
        unrealizedPnlMicros: unrealizedPnl.toString(),
        observedAt,
      }
    })
    .toSorted((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))

  const normalizedHeld =
    held.length === 0
      ? undefined
      : (() => {
          const seed = normalizationFixture(held.length)
          const bindings = seed.bindings.map((binding, idx) => {
            const p = held[idx]!
            const qty = BigInt(p.quantityAtoms)
            const absQty = (qty < 0n ? -qty : qty).toString()
            return {
              ...binding,
              symbol: p.symbol,
              quantityAtoms: absQty,
              protection: {
                _tag: qty > 0n ? ('Bracket' as const) : ('EquityShortBracket' as const),
                stopPriceMicros: p.stopPriceMicros,
                stopLimitPriceMicros: p.stopLimitPriceMicros,
                profitLimitPriceMicros: p.profitLimitPriceMicros,
              },
            }
          })
          const bindingByClientId = new Map(bindings.map((binding, idx) => [binding.clientOrderId, held[idx]!]))
          const rows = seed.snapshot.history.orders.rows.map((observed) => {
            const p = bindingByClientId.get(observed.value.clientOrderId)!
            const qty = BigInt(p.quantityAtoms)
            const absQty = (qty < 0n ? -qty : qty).toString()
            const entrySide = qty > 0n ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
            const exitSide = qty > 0n ? BrokerOrderSide.Sell : BrokerOrderSide.Buy
            const children = (observed.value.legs ?? []).map((child, j) => ({
              ...child,
              accountId,
              symbol: p.symbol,
              side: exitSide,
              quantityAtoms: absQty,
              status: j === 0 ? (p.stopOrderStatus ?? BrokerOrderStatus.New) : BrokerOrderStatus.New,
              limitPriceMicros: j === 0 ? p.stopLimitPriceMicros : p.profitLimitPriceMicros,
              ...(j === 0 ? { stopPriceMicros: p.stopPriceMicros } : {}),
              createdAt: observedAt,
              updatedAt: observedAt,
              submittedAt: observedAt,
              observedAt,
            }))
            return {
              ...observed,
              evidence: { ...observed.evidence, observedAt },
              value: {
                ...observed.value,
                accountId,
                symbol: p.symbol,
                side: entrySide,
                status: BrokerOrderStatus.Filled,
                quantityAtoms: absQty,
                filledQuantityAtoms: absQty,
                legs: children,
                createdAt: observedAt,
                updatedAt: observedAt,
                submittedAt: observedAt,
                filledAt: observedAt,
                observedAt,
              },
            }
          })
          return Result.getOrThrow(
            normalizeSnapshot(
              {
                ...seed.snapshot,
                account: { ...seed.snapshot.account, value: { ...seed.snapshot.account.value, id: accountId } },
                history: { ...seed.snapshot.history, orders: { ...seed.snapshot.history.orders, rows } },
              },
              bindings,
            ),
          )
        })()

  let stopIdx = 0
  const orders =
    normalizedHeld !== undefined
      ? normalizedHeld.orderEvents
          .map((event) => {
            const base = { ...event.order, schemaVersion: 'bayn.order.v3' as const }
            if (options?.overrideStopOrder !== undefined && base.orderType === OrderType.StopLimit) {
              return options.overrideStopOrder(base as unknown as Record<string, unknown>, stopIdx++) as typeof base
            }
            return base
          })
          .toSorted((left, right) =>
            left.brokerOrderId < right.brokerOrderId ? -1 : left.brokerOrderId > right.brokerOrderId ? 1 : 0,
          )
      : []

  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros,
      cashMicros: equityMicros,
      buyingPowerMicros,
      observedAt,
    },
    positions,
    positionsObservedAt: observedAt,
    orders,
    ordersObservedAt: observedAt,
    unknownOrderCount: 0,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const brokerState = {
    ...brokerStateBase,
    reconciliation: {
      ...brokerStateBase.reconciliation,
      expectedHash: stateHash,
      observedHash: stateHash,
      reconciledAt: observedAt,
    },
  }
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      brokerState,
      concurrentDisjointPositions: true,
    }),
  )
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    priceUsd,
    perSymbol(() => 10_000),
  )
  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    let close = priceUsd
    if (decliningP2) {
      close = barMinute <= origin - 30 ? Number((originPriceUsd * 1.004).toFixed(4)) : originPriceUsd
    } else if (barMinute === origin - 30) {
      close = Number((originPriceUsd * 0.998).toFixed(4))
    } else if (barMinute === origin) {
      close = originPriceUsd
    } else {
      close = priceUsd
    }
    return {
      ...bar,
      open: close,
      close,
      high: Number((close + 0.05).toFixed(4)),
      low: Number((close - 0.05).toFixed(4)),
      vwap: close,
      volume: options?.barVolume ?? 100_000,
    }
  })
  const rawQuotes = raw.quotes.map((quote) => ({
    ...quote,
    bidPrice: Number((priceUsd - spreadHalfUsd).toFixed(2)),
    askPrice: Number((priceUsd + spreadHalfUsd).toFixed(2)),
    bidSize: 5_000,
    askSize: 5_000,
  }))
  const rawTrades = raw.trades.map((trade) => ({ ...trade, price: priceUsd }))
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    shortAllowed,
    true,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
    }),
  )
  const makePricingSnapshot = (symbols: readonly string[], pricingAt: string) => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const endMs = Date.parse(pricingQuery.rangeEndAt)
    const quotes = symbols.map((symbol) => {
      const q = snapshot.latestQuotes[symbol]!
      const eventAt = new Date(endMs).toISOString()
      return {
        ...q,
        eventAt,
        ingestedAt: eventAt,
        bidPrice: Number((priceUsd - spreadHalfUsd).toFixed(2)),
        askPrice: Number((priceUsd + spreadHalfUsd).toFixed(2)),
        bidSize: 5_000,
        askSize: 5_000,
      }
    })
    const bars = symbols.map((symbol) => {
      const bar = snapshot.bars.find((b) => b.symbol === symbol && Date.parse(b.eventAt) === endMs - 60_000)!
      return { ...bar, close: priceUsd, volume: options?.barVolume ?? 100_000 }
    })
    const trades = symbols.map((symbol) => {
      const eventAt = new Date(endMs).toISOString()
      return {
        ...snapshot.trades.find((t) => t.symbol === symbol)!,
        eventAt,
        ingestedAt: eventAt,
        price: priceUsd,
      }
    })
    return streamingFixtureFromRaw(
      {
        bars,
        quotes,
        trades,
      },
      pricingQuery,
    ).snapshot
  }

  return {
    minute,
    origin,
    calendar,
    sessionDate,
    openMs,
    observedAt,
    accountId,
    portfolio,
    protocol,
    snapshot,
    draft,
    observation,
    protectionGroups: normalizedHeld?.protectionGroups,
    makePricingSnapshot,
  }
}

const buildBatch = async (fixture: ReturnType<typeof makeFixture>, featureFlags?: BaynFeatureFlags) => {
  const startedMs = Date.parse(fixture.observedAt) + 50
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  const owned = Result.getOrThrow(ownJevObservation(fixture.observation.payload))
  const prepared = Result.getOrThrow(
    prepareJevTradingSignalBatch(
      owned,
      expiresAt,
      JevBatchPlanVersion.V8,
      featureFlags === undefined ? undefined : { featureFlags },
    ),
  )
  const plan = prepared.plan
  const candidates = await Effect.runPromise(
    Effect.gen(function* () {
      const out = []
      for (const candidate of plan.candidates) {
        if (candidate.status === JevCandidatePlanStatus.Excluded) {
          out.push({ status: JevCandidateResultStatus.Excluded as const, symbol: candidate.symbol })
          continue
        }
        const req = candidate.request
        const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
        const v59Req = built.jevRequest as V59XenonJevRequest
        const response = makeV59Response(v59Req)
        const handoffMaterial = {
          schemaVersion: 'bayn.entry-handoff.v6' as const,
          requestId: req.requestId,
          inputHash: req.requestHash,
          visualRequestHash: built.chartHash,
          recordedAt: new Date(startedMs + 20).toISOString(),
          disposition: { status: 'READY' as const, jevRequest: v59Req, jevRequestHash: built.jevRequestHash },
        }
        const handoff = { ...handoffMaterial, handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)) }
        const jev = {
          status: 'RECEIVED' as const,
          inference: {
            requestHash: built.jevRequestHash,
            responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
            startedAt: new Date(startedMs + 30).toISOString(),
            completedAt: new Date(startedMs + 130).toISOString(),
            response,
          },
        }
        const receipt = Result.getOrThrow(
          makeJevEvaluationReceipt(req, {
            schemaVersion: 'bayn.jev-evaluation-receipt.v3',
            requestId: req.requestId,
            startedAt: new Date(startedMs + 10).toISOString(),
            completedAt: new Date(startedMs + 150).toISOString(),
            outcome: {
              status: JevOutcome.Completed,
              completion: { handoff, completedAt: new Date(startedMs + 140).toISOString(), jev },
            },
          }),
        )
        const resolution = Result.getOrThrow(
          makeJevResolution(req, receipt, {
            schemaVersion: 'bayn.jev-evaluation-resolution.v1',
            requestId: req.requestId,
            status: JevResolutionStatus.Recorded,
            receiptHash: receipt.receiptHash,
          }),
        )
        out.push({
          status: JevCandidateResultStatus.Resolved as const,
          symbol: candidate.symbol,
          requestId: req.requestId,
          receipt,
          resolution,
        })
      }
      return out
    }).pipe(Effect.provide(TestClock.layer())),
  )
  const completedAt = new Date(startedMs + 200).toISOString()
  const decidedAt = new Date(startedMs + 210).toISOString()
  const batchResult = Result.getOrThrow(
    makeJevBatchResult(plan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: plan.batchId,
      completedAt,
      candidates,
    }),
  )
  return { prepared, plan, batchResult, decidedAt }
}

const makeManualOrder = (input: {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly refPriceUsd: number
  readonly notionalMicros: bigint
  readonly tag?: XenonPlannedEnterOrder['tag']
  readonly stopBps?: number
  readonly maxHoldMinutes?: number
}): XenonPlannedEnterOrder => {
  const stopBps = input.stopBps ?? 150
  const bracketMicros = planXenonProtectiveBracket({
    symbol: input.symbol,
    side: input.side,
    refPriceMicros: usdToMicros(input.refPriceUsd),
    stopBps,
    stopLimitSlippageBps: 20,
    entryLimitSlippageBps: 10,
  })!
  return {
    action: 'ENTER',
    symbol: input.symbol,
    side: input.side,
    notionalMicros: input.notionalMicros,
    notionalUsd: Number(input.notionalMicros) / 1_000_000,
    stopPrice: Number(bracketMicros.stopPriceMicros) / 1_000_000,
    maxHoldMinutes: input.maxHoldMinutes ?? 149,
    tag: input.tag ?? 'P2_MID_ETF',
    bracketMicros,
  }
}

const computeEntryAndExitLoss = (input: {
  readonly protocol: ReturnType<typeof makeFixture>['protocol']
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly feeAt: string
  readonly entryPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly shares: bigint
}): bigint => {
  const quantityAtoms = input.shares * quantityScale
  const notionalMicros = input.shares * input.entryPriceMicros
  const fees = Result.getOrThrow(
    calculateSessionFees(
      [{ symbol: input.symbol, side: input.side === 'SHORT' ? 'sell' : 'buy', quantityAtoms, notionalMicros }],
      input.protocol.executionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      input.feeAt,
    ),
  )
  if (input.side === 'SHORT') {
    const proceeds = notionalMicros - fees.cashMicros
    const stopCost = Result.getOrThrow(
      shortCoverCostMicros({
        protocol: input.protocol,
        symbol: input.symbol,
        feeAt: input.feeAt,
        quantityAtoms,
        priceMicros: input.stopLimitPriceMicros,
      }),
    )
    return stopCost > proceeds ? stopCost - proceeds : 0n
  }
  const acq = notionalMicros + fees.cashMicros
  const exit = Result.getOrThrow(
    jevExitLimitValue({
      protocol: input.protocol,
      symbol: input.symbol,
      feeAt: input.feeAt,
      quantityAtoms,
      limitPriceMicros: input.stopLimitPriceMicros,
    }),
  )
  return acq > exit.conservativeNetMicros ? acq - exit.conservativeNetMicros : 0n
}

const fundingObs = (fixture: ReturnType<typeof makeFixture>) => ({
  protocol: fixture.protocol,
  snapshot: fixture.snapshot,
  portfolio: fixture.portfolio,
  ...(fixture.observation.payload.equityShortEligibility === undefined
    ? {}
    : { equityShortEligibility: fixture.observation.payload.equityShortEligibility }),
})

const buildExecDoc = async (
  fixture: ReturnType<typeof makeFixture>,
  compiled: Result.Result.Success<ReturnType<typeof compileJevEntry>>,
) => {
  const { draft, portfolio, protocol, calendar, sessionDate } = fixture
  const { brokerState } = portfolio
  const { account } = brokerState
  const strategy = makeJevStrategyRuntime(protocol, provenance)
  const policy = Result.getOrThrow(strategyExecutionRiskPolicy(account.accountId, strategy, BrokerEnvironment.Sandbox))
  const evaluatedAt = new Date(Date.parse(compiled.decision.decidedAt) + 50).toISOString()
  const authority = {
    schemaVersion: legacyAuthorityStateSchemaVersion,
    generationHash: compiled.decision.evidence.observation.authorityGenerationHash,
    maximum: Authority.Execution,
    effective: Authority.Execution,
    kill: KillState.Clear,
    version: 1,
    updatedAt: evaluatedAt,
  }
  const reconciliation: ReconciliationPassResult = {
    brokerState,
    ...(fixture.protectionGroups === undefined ? {} : { protectionGroups: fixture.protectionGroups }),
    report: {
      reconciliation: brokerState.reconciliation,
      metrics: {
        brokerPollAgeMs: 0,
        oldestUnknownMutationAgeMs: 0,
        cashDifferenceMicros: '0',
        positionDifferenceMicros: '0',
        equityDifferenceMicros: '0',
        accountingExact: true,
        discrepancyCount: 0,
      },
    },
    riskContext: {
      tradingDate: sessionDate,
      authority,
      authorityObservedAt: evaluatedAt,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: account.equityMicros,
      peakEquityMicros: account.equityMicros,
    },
  }
  const decision = await Effect.runPromise(
    buildCompiledCycleDecision(
      {
        authorityGenerationHash: authority.generationHash,
        cycle: { ...makeInitialCycle(draft, account.observedAt), state: CycleState.Active },
        executionModel: protocol.executionModel,
        policy,
        reconcile: Effect.succeed(reconciliation),
        strategy,
      },
      { authorityRequirement: Authority.Execution, documentMode: Authority.Execution },
      { ...compiled, signalDate: sessionDate },
      { schemaVersion: 'bayn.observe-decision-facts.v2', calendar: { value: calendar }, reconciliation, evaluatedAt },
    ).pipe(
      Effect.provideService(DecisionConstruction, {
        observe: constructObserveShadowDecision,
        execution: constructExecutionDecision,
      }),
    ),
  )
  return Result.getOrThrow(decodeExecutionDecisionDocument(JSON.parse(JSON.stringify(decision))))
}

describe('V60 executable stop-limit risk budget and held risk accounting', () => {
  test('enforces exact maximal per-order budget (210bp 3x & 70bp 1x) on ETF nominal riskCap LONG and SHORT without widening stops', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      for (const [_label, flags, budget, notionalMicros] of [
        ['1x', defaultBaynFeatureFlags, PER_ORDER_1X_MICROS, 43_402_460_000n],
        ['3x', TRIPLE_RISK_FLAGS, PER_ORDER_3X_MICROS, 130_207_390_000n],
      ] as const) {
        const fixture = makeFixture({ priceUsd: 100, shortAllowed: true })
        const cap = entryCapacity(
          { protocol: fixture.protocol, portfolio: fixture.portfolio },
          { featureFlags: flags },
        )!
        const order = makeManualOrder({ symbol: 'QQQ', side, refPriceUsd: 100, notionalMicros, tag: 'P2_MID_ETF' })
        const funded = Result.getOrThrow(
          fundXenonEntry(fundingObs(fixture), order, cap.availableSharesFor, {
            executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
            minute: fixture.minute,
            originatingMinute: fixture.origin,
            originatingBarCloseMicros: usdToMicros(100),
            featureFlags: flags,
            remainingOpenRiskMicros: cap.remainingOpenRiskMicros,
            buyingPowerMicros: cap.buyingPowerMicros,
          }),
        )!
        expect(funded).not.toBeNull()
        // Stop prices stay exactly equal to planXenonProtectiveBracket (never repriced/widened).
        expect(funded.exitPlan.levels.stopPriceMicros).toBe(order.bracketMicros.stopPriceMicros.toString())
        expect(funded.exitPlan.levels.stopLimitPriceMicros).toBe(order.bracketMicros.stopLimitPriceMicros.toString())

        const loss = conservativeLossOf(funded)
        const nextShareLoss = computeEntryAndExitLoss({
          protocol: fixture.protocol,
          symbol: 'QQQ',
          side,
          feeAt: fixture.snapshot.manifest.rangeEndAt,
          entryPriceMicros: entryPriceOf(funded),
          stopLimitPriceMicros: BigInt(funded.exitPlan.levels.stopLimitPriceMicros),
          shares: sharesOf(funded) + 1n,
        })
        expect(loss).toBeLessThanOrEqual(budget)
        expect(nextShareLoss).toBeGreaterThan(budget)
      }
    }
  })

  test('clips grace-minute adverse drift (+22bp) SEMI LONG and SHORT to declared per-order risk budget', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const originUsd = 100
      const driftedUsd = side === 'LONG' ? 100.22 : 99.78
      const fixture = makeFixture({
        minute: 181,
        originPriceUsd: originUsd,
        priceUsd: driftedUsd,
        shortAllowed: true,
        barVolume: 100_000,
      })
      const cap = entryCapacity(
        { protocol: fixture.protocol, portfolio: fixture.portfolio },
        { featureFlags: TRIPLE_RISK_FLAGS },
      )!
      const order = makeManualOrder({
        symbol: 'NVDA',
        side,
        refPriceUsd: originUsd,
        notionalMicros: 108_000_000_000n,
        tag: 'P2_MID_SEMI',
      })
      const funded = Result.getOrThrow(
        fundXenonEntry(fundingObs(fixture), order, cap.availableSharesFor, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: fixture.minute,
          originatingMinute: fixture.origin,
          originatingBarCloseMicros: usdToMicros(originUsd),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: cap.remainingOpenRiskMicros,
          buyingPowerMicros: cap.buyingPowerMicros,
        }),
      )!
      expect(funded).not.toBeNull()
      expect(funded.exitPlan.levels.stopPriceMicros).toBe(order.bracketMicros.stopPriceMicros.toString())
      expect(funded.exitPlan.levels.stopLimitPriceMicros).toBe(order.bracketMicros.stopLimitPriceMicros.toString())
      expect(conservativeLossOf(funded)).toBeLessThanOrEqual(PER_ORDER_3X_MICROS)
      const nextShareLoss = computeEntryAndExitLoss({
        protocol: fixture.protocol,
        symbol: 'NVDA',
        side,
        feeAt: fixture.snapshot.manifest.rangeEndAt,
        entryPriceMicros: entryPriceOf(funded),
        stopLimitPriceMicros: BigInt(funded.exitPlan.levels.stopLimitPriceMicros),
        shares: sharesOf(funded) + 1n,
      })
      expect(nextShareLoss).toBeGreaterThan(PER_ORDER_3X_MICROS)
    }
  })

  test('accounts for outward tick rounding on low-priced INTC ($15.00) LONG and SHORT', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const fixture = makeFixture({ priceUsd: 15, spreadHalfUsd: 0.01, shortAllowed: true, barVolume: 500_000 })
      const cap = entryCapacity(
        { protocol: fixture.protocol, portfolio: fixture.portfolio },
        { featureFlags: TRIPLE_RISK_FLAGS },
      )!
      const order = makeManualOrder({
        symbol: 'INTC',
        side,
        refPriceUsd: 15,
        notionalMicros: 130_207_390_000n,
        tag: 'P2_MID_SEMI',
      })
      const funded = Result.getOrThrow(
        fundXenonEntry(fundingObs(fixture), order, cap.availableSharesFor, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: fixture.minute,
          originatingMinute: fixture.origin,
          originatingBarCloseMicros: usdToMicros(15),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: cap.remainingOpenRiskMicros,
          buyingPowerMicros: cap.buyingPowerMicros,
        }),
      )!
      expect(funded).not.toBeNull()
      expect(conservativeLossOf(funded)).toBeLessThanOrEqual(PER_ORDER_3X_MICROS)
      const nextShareLoss = computeEntryAndExitLoss({
        protocol: fixture.protocol,
        symbol: 'INTC',
        side,
        feeAt: fixture.snapshot.manifest.rangeEndAt,
        entryPriceMicros: entryPriceOf(funded),
        stopLimitPriceMicros: BigInt(funded.exitPlan.levels.stopLimitPriceMicros),
        shares: sharesOf(funded) + 1n,
      })
      expect(nextShareLoss).toBeGreaterThan(PER_ORDER_3X_MICROS)
    }
  })

  test('steps down 1 whole share when price-only fits remaining risk budget but entry+exit fees push it over', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const fixture = makeFixture({
        minute: 180,
        priceUsd: 100,
        shortAllowed: true,
        barVolume: 100_000,
      })
      const order = makeManualOrder({
        symbol: 'QQQ',
        side,
        refPriceUsd: 100,
        notionalMicros: 50_000_000_000n,
        tag: 'P2_MID_ETF',
      })
      const entry =
        side === 'LONG'
          ? 100_020_000n // ask
          : 99_980_000n // bid
      const stopLimit = order.bracketMicros.stopLimitPriceMicros
      const targetShares = 400n
      const priceOnlyPerShare = side === 'LONG' ? entry - stopLimit : stopLimit - entry
      const priceOnlyLoss = targetShares * priceOnlyPerShare
      const fullLossWithFees = computeEntryAndExitLoss({
        protocol: fixture.protocol,
        symbol: 'QQQ',
        side,
        feeAt: fixture.snapshot.manifest.rangeEndAt,
        entryPriceMicros: entry,
        stopLimitPriceMicros: stopLimit,
        shares: targetShares,
      })
      expect(fullLossWithFees).toBeGreaterThan(priceOnlyLoss)
      // Construct a remaining risk budget strictly between priceOnlyLoss and fullLossWithFees.
      const tightBudget = priceOnlyLoss + 1n
      expect(tightBudget).toBeLessThan(fullLossWithFees)

      const funded = Result.getOrThrow(
        fundXenonEntry(fundingObs(fixture), order, () => targetShares, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: fixture.minute,
          originatingMinute: fixture.origin,
          originatingBarCloseMicros: usdToMicros(100),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: tightBudget,
          buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
        }),
      )!
      expect(funded).not.toBeNull()
      expect(sharesOf(funded)).toBe(targetShares - 1n)
      expect(conservativeLossOf(funded)).toBeLessThanOrEqual(tightBudget)
    }
  })

  test('entryCapacity on V60 charges mark-to-stopLimit + exit fees for New and Pending stops and matches heldBracketRisk + exit fees', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      for (const stopOrderStatus of [BrokerOrderStatus.New, BrokerOrderStatus.Held] as const) {
        const qty = side === 'LONG' ? 100n * quantityScale : -100n * quantityScale
        const avgEntry = 100_000_000n
        const mark = side === 'LONG' ? 105_000_000n : 95_000_000n
        const stopPrice = side === 'LONG' ? 98_500_000n : 101_500_000n
        const stopLimitPrice = side === 'LONG' ? 98_300_000n : 101_710_000n
        const profitLimitPrice = side === 'LONG' ? 115_000_000n : 85_000_000n

        const fixture = makeFixture({
          held: [
            {
              symbol: 'NVDA',
              quantityAtoms: qty.toString(),
              averageEntryPriceMicros: avgEntry.toString(),
              marketPriceMicros: mark.toString(),
              stopPriceMicros: stopPrice.toString(),
              stopLimitPriceMicros: stopLimitPrice.toString(),
              profitLimitPriceMicros: profitLimitPrice.toString(),
              stopOrderStatus,
            },
          ],
        })
        const cap = entryCapacity(
          { protocol: fixture.protocol, portfolio: fixture.portfolio },
          { featureFlags: TRIPLE_RISK_FLAGS },
        )!
        expect(cap).not.toBeNull()

        const absQty = 100n * quantityScale
        const priceRisk =
          side === 'LONG'
            ? ((mark - stopLimitPrice) * absQty) / quantityScale
            : ((stopLimitPrice - mark) * absQty) / quantityScale
        const feeAt = fixture.portfolio.brokerState.positionsObservedAt
        const exitFees =
          side === 'LONG'
            ? (() => {
                const ev = Result.getOrThrow(
                  jevExitLimitValue({
                    protocol: fixture.protocol,
                    symbol: 'NVDA',
                    feeAt,
                    quantityAtoms: absQty,
                    limitPriceMicros: stopLimitPrice,
                  }),
                )
                return ev.proceedsMicros - ev.conservativeNetMicros
              })()
            : Result.getOrThrow(
                shortCoverCostMicros({
                  protocol: fixture.protocol,
                  symbol: 'NVDA',
                  feeAt,
                  quantityAtoms: absQty,
                  priceMicros: stopLimitPrice,
                }),
              ) -
              (absQty * stopLimitPrice + quantityScale - 1n) / quantityScale

        // Compare directly against execution-fence heldBracketRisk (price-only) + exit fees.
        const heldPriceOnly = Result.getOrThrow(
          heldBracketRisk(
            fixture.portfolio.brokerState.positions.map((p) => ({
              symbol: p.symbol,
              quantityAtoms: p.quantityAtoms,
              marketPriceMicros: p.marketPriceMicros,
            })),
            fixture.portfolio.brokerState.orders
              .filter(
                (o) =>
                  o.orderType === OrderType.StopLimit ||
                  (o.orderType === OrderType.Limit && o.parentBrokerOrderId !== undefined),
              )
              .map((o) => ({
                ...o,
                side: o.side.toLowerCase(),
                orderType: o.orderType === OrderType.StopLimit ? 'stop_limit' : 'limit',
                status: o.status === OrderStatus.Pending ? 'held' : 'new',
              })) as never,
          ),
        )
        expect(heldPriceOnly).toBe(priceRisk)
        const expectedRemaining = OPEN_RISK_3X_MICROS - (priceRisk + exitFees)
        expect(cap.remainingOpenRiskMicros).toBe(expectedRemaining)
        // Strictly less remaining capacity than naive avgEntry-to-stopPrice!
        const naiveAvgToStop =
          ((side === 'LONG' ? avgEntry - stopPrice : stopPrice - avgEntry) * absQty) / quantityScale
        expect(priceRisk + exitFees).toBeGreaterThan(naiveAvgToStop)
      }
    }
  })

  test('entryCapacity on V60 fails closed when held stop-limit is breached or misordered/missing limitPriceMicros', () => {
    // Breached LONG (mark <= stopLimit)
    const breachedLong = makeFixture({
      held: [
        {
          symbol: 'NVDA',
          quantityAtoms: (10n * quantityScale).toString(),
          averageEntryPriceMicros: '100000000',
          marketPriceMicros: '98300000',
          stopPriceMicros: '98500000',
          stopLimitPriceMicros: '98300000',
          profitLimitPriceMicros: '115000000',
        },
      ],
    })
    expect(
      entryCapacity(
        { protocol: breachedLong.protocol, portfolio: breachedLong.portfolio },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    ).toBeNull()

    // Breached SHORT (mark >= stopLimit)
    const breachedShort = makeFixture({
      held: [
        {
          symbol: 'NVDA',
          quantityAtoms: (-10n * quantityScale).toString(),
          averageEntryPriceMicros: '100000000',
          marketPriceMicros: '101800000',
          stopPriceMicros: '101500000',
          stopLimitPriceMicros: '101710000',
          profitLimitPriceMicros: '85000000',
        },
      ],
    })
    expect(
      entryCapacity(
        { protocol: breachedShort.protocol, portfolio: breachedShort.portfolio },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    ).toBeNull()

    // Misordered LONG stop (limit > stop)
    const misordered = makeFixture({
      held: [
        {
          symbol: 'NVDA',
          quantityAtoms: (10n * quantityScale).toString(),
          averageEntryPriceMicros: '100000000',
          marketPriceMicros: '100000000',
          stopPriceMicros: '98500000',
          stopLimitPriceMicros: '98600000',
          profitLimitPriceMicros: '115000000',
        },
      ],
    })
    expect(
      entryCapacity(
        { protocol: misordered.protocol, portfolio: misordered.portfolio },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    ).toBeNull()

    // Missing limitPriceMicros on StopLimit (bypassing decodeJevPortfolio to verify entryCapacity fails closed directly)
    const missingLimitBase = makeFixture({
      held: [
        {
          symbol: 'NVDA',
          quantityAtoms: (10n * quantityScale).toString(),
          averageEntryPriceMicros: '100000000',
          marketPriceMicros: '100000000',
          stopPriceMicros: '98500000',
          stopLimitPriceMicros: '98300000',
          profitLimitPriceMicros: '115000000',
        },
      ],
    })
    const mutatedOrders = missingLimitBase.portfolio.brokerState.orders.map((order) => {
      if (order.orderType !== OrderType.StopLimit) return order
      const { limitPriceMicros: _dropped, ...rest } = order
      return rest
    })
    const missingLimitPortfolio = {
      ...missingLimitBase.portfolio,
      brokerState: {
        ...missingLimitBase.portfolio.brokerState,
        orders: mutatedOrders,
      },
    }
    expect(
      entryCapacity(
        { protocol: missingLimitBase.protocol, portfolio: missingLimitPortfolio as never },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    ).toBeNull()
  })

  test('V60 1x multi-leg basket proportionally scales when combined stop-limit risk exceeds remaining open risk', async () => {
    // Held AAPL eats ~$2,403 of the 1x 375bp open-risk budget ($3,487.70), leaving ~$1,085
    // so each single P2 leg fits alone ($651.04 budget), but the 3-leg basket exceeds remaining open risk.
    const heldFixture = makeFixture({
      minute: 180,
      priceUsd: 100,
      shortAllowed: false,
      held: [
        {
          symbol: 'AAPL',
          quantityAtoms: (1_000n * quantityScale).toString(),
          averageEntryPriceMicros: '100000000',
          marketPriceMicros: '100000000',
          stopPriceMicros: '97800000',
          stopLimitPriceMicros: '97600000',
          profitLimitPriceMicros: '115000000',
        },
      ],
    })
    const cap = entryCapacity(
      { protocol: heldFixture.protocol, portfolio: heldFixture.portfolio },
      { featureFlags: defaultBaynFeatureFlags },
    )!
    expect(cap).not.toBeNull()
    expect(cap.remainingOpenRiskMicros).toBeLessThan(1_150_000_000n)
    expect(cap.remainingOpenRiskMicros).toBeGreaterThan(950_000_000n)

    const flatFixture = makeFixture({ minute: 180, priceUsd: 100, shortAllowed: false })
    const flatObs = {
      protocol: flatFixture.protocol,
      snapshot: flatFixture.snapshot,
      portfolio: flatFixture.portfolio,
      equityShortEligibility: flatFixture.observation.payload.equityShortEligibility,
      ...(flatFixture.observation.payload.xenonHistory === undefined
        ? {}
        : { xenonHistory: flatFixture.observation.payload.xenonHistory }),
    }
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(flatObs, {
        graceMinutes: 2,
        featureFlags: defaultBaynFeatureFlags,
      }),
    )
    expect(plan.featureContexts.length).toBe(3)

    const batch = await buildBatch(flatFixture, defaultBaynFeatureFlags)
    const bySymbol = new Map(
      batch.batchResult.candidates.flatMap((c) => {
        if (c.status !== JevCandidateResultStatus.Resolved) return []
        const completion =
          c.receipt !== null && c.receipt.outcome.status === JevOutcome.Completed
            ? c.receipt.outcome.completion
            : undefined
        if (
          completion === undefined ||
          completion.handoff.disposition.status !== 'READY' ||
          completion.jev.status !== 'RECEIVED'
        )
          return []
        return [
          [
            c.symbol,
            {
              request: completion.handoff.disposition.jevRequest as V59XenonJevRequest,
              rawResponse: completion.jev.inference.response,
            },
          ],
        ]
      }),
    )
    const basket = Result.getOrThrow(
      selectFundedXenonBasket(fundingObs(flatFixture), cap, plan, (symbol) => bySymbol.get(symbol), {
        featureFlags: defaultBaynFeatureFlags,
      }),
    )
    expect(basket.selected).toHaveLength(1)
    const selectedPlan = basket.selected[0]!.exitPlan
    const legLoss =
      'collateralMicros' in selectedPlan
        ? -BigInt(selectedPlan.estimatedStopPnlMicros)
        : BigInt(selectedPlan.acquisitionCostMicros) - BigInt(selectedPlan.estimatedStopNetMicros)
    // Leg must be scaled strictly below unscaled 1x per-order risk budget ($651.04) so all 3 legs fit together!
    expect(legLoss).toBeLessThan((PER_ORDER_1X_MICROS * 9n) / 10n)
    expect(legLoss).toBeLessThanOrEqual(cap.remainingOpenRiskMicros)
  })

  test('V60 3x marginal BP accounts for entry fees and 150% short collateral rounding, rejecting infeasible 1-share', async () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const fixture = makeFixture({
        minute: 180,
        priceUsd: 100,
        shortAllowed: true,
        decliningP2: side === 'SHORT',
        barVolume: 100_000,
      })
      const order = makeManualOrder({
        symbol: 'QQQ',
        side,
        refPriceUsd: 100,
        notionalMicros: 50_000_000_000n,
        tag: 'P2_MID_ETF',
      })
      const entry = side === 'LONG' ? 100_020_000n : 99_980_000n
      const targetShares = 100n
      const notional = targetShares * entry
      const entryFees = Result.getOrThrow(
        calculateSessionFees(
          [
            {
              symbol: 'QQQ',
              side: side === 'SHORT' ? 'sell' : 'buy',
              quantityAtoms: targetShares * quantityScale,
              notionalMicros: notional,
            },
          ],
          fixture.protocol.executionModel,
          1_000_000n,
          cryptoMaximumTakerFeeBps,
          fixture.snapshot.manifest.rangeEndAt,
        ),
      ).cashMicros
      const rawBp = side === 'SHORT' ? (notional * 3n + 1n) / 2n : notional
      // Set BP to exactly rawBp (1 micro short of fees if fees > 0, else rawBp - 1n).
      const marginalBp = entryFees > 0n ? rawBp + entryFees - 1n : rawBp - 1n
      const funded = Result.getOrThrow(
        fundXenonEntry(fundingObs(fixture), order, () => targetShares, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: fixture.minute,
          originatingMinute: fixture.origin,
          originatingBarCloseMicros: usdToMicros(100),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: OPEN_RISK_3X_MICROS,
          buyingPowerMicros: marginalBp,
        }),
      )!
      expect(funded).not.toBeNull()
      expect(sharesOf(funded)).toBe(targetShares - 1n)
      expect(requiredBpOf(funded)).toBeLessThanOrEqual(marginalBp)

      // Infeasible BP (< 1 share) returns null cleanly.
      const impossible = Result.getOrThrow(
        fundXenonEntry(fundingObs(fixture), order, () => targetShares, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: fixture.minute,
          originatingMinute: fixture.origin,
          originatingBarCloseMicros: usdToMicros(100),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: OPEN_RISK_3X_MICROS,
          buyingPowerMicros: entry - 1n,
        }),
      )
      expect(impossible).toBeNull()
    }
  })

  test('single drifted leg capped by per-order risk budget does NOT shrink unrelated non-drifted basket legs', async () => {
    const fixture = makeFixture({
      minute: 181,
      originPriceUsd: 100,
      priceUsd: 100,
      shortAllowed: false,
      barVolume: 100_000,
    })
    const obs = {
      protocol: fixture.protocol,
      snapshot: fixture.snapshot,
      portfolio: fixture.portfolio,
      equityShortEligibility: fixture.observation.payload.equityShortEligibility,
      ...(fixture.observation.payload.xenonHistory === undefined
        ? {}
        : { xenonHistory: fixture.observation.payload.xenonHistory }),
    }
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(obs, {
        graceMinutes: 2,
        featureFlags: TRIPLE_RISK_FLAGS,
      }),
    )
    expect(plan.featureContexts.length).toBeGreaterThanOrEqual(2)
    // Pick the first two LONG orders and give the first leg a huge notional that exceeds its per-order risk budget.
    const [firstCtx, secondCtx] = plan.featureContexts
    expect(firstCtx).toBeDefined()
    expect(secondCtx).toBeDefined()
    // Build a custom basket where leg 1 is riskCap-clipped and leg 2 is comfortably within budget.
    const inflatedFirst: XenonPlannedEnterOrder = {
      ...firstCtx!.order,
      notionalMicros: 130_000_000_000n,
      notionalUsd: 130_000,
    }
    const modestSecond: XenonPlannedEnterOrder = {
      ...secondCtx!.order,
      notionalMicros: 20_000_000_000n,
      notionalUsd: 20_000,
    }
    const cap = entryCapacity(
      { protocol: fixture.protocol, portfolio: fixture.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )!
    const secondStandalone = Result.getOrThrow(
      fundXenonEntry(
        {
          protocol: fixture.protocol,
          snapshot: fixture.snapshot,
          portfolio: fixture.portfolio,
          ...(fixture.observation.payload.equityShortEligibility === undefined
            ? {}
            : { equityShortEligibility: fixture.observation.payload.equityShortEligibility }),
        },
        modestSecond,
        cap.availableSharesFor,
        {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: fixture.minute,
          originatingMinute: fixture.origin,
          originatingBarCloseMicros: usdToMicros(100),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: cap.remainingOpenRiskMicros,
          buyingPowerMicros: cap.buyingPowerMicros,
        } as never,
      ),
    )!
    const customPlan = {
      ...plan,
      fullOriginatingOrders: [modestSecond, inflatedFirst],
      featureContexts: [
        { ...secondCtx!, order: modestSecond },
        { ...firstCtx!, order: inflatedFirst },
      ],
    }
    const batch = await buildBatch(fixture, TRIPLE_RISK_FLAGS)
    const bySymbol = new Map(
      batch.batchResult.candidates.flatMap((c) => {
        if (c.status !== JevCandidateResultStatus.Resolved) return []
        const completion =
          c.receipt !== null && c.receipt.outcome.status === JevOutcome.Completed
            ? c.receipt.outcome.completion
            : undefined
        if (
          completion === undefined ||
          completion.handoff.disposition.status !== 'READY' ||
          completion.jev.status !== 'RECEIVED'
        )
          return []
        return [
          [
            c.symbol,
            {
              request: completion.handoff.disposition.jevRequest as V59XenonJevRequest,
              rawResponse: completion.jev.inference.response,
            },
          ],
        ]
      }),
    )
    const basket = Result.getOrThrow(
      selectFundedXenonBasket(
        {
          protocol: fixture.protocol,
          snapshot: fixture.snapshot,
          portfolio: fixture.portfolio,
          ...(fixture.observation.payload.equityShortEligibility === undefined
            ? {}
            : { equityShortEligibility: fixture.observation.payload.equityShortEligibility }),
        },
        cap,
        customPlan,
        (symbol) => bySymbol.get(symbol),
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    expect(basket.selected).toHaveLength(1)
    const keptLeg = basket.selected[0]!
    expect(keptLeg.symbol).toBe(modestSecond.symbol)
    // Non-drifted leg stays at its exact unclipped standalone share count.
    expect(BigInt(keptLeg.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(sharesOf(secondStandalone))
  })

  test('V59 entryCapacity and fundXenonEntry remain completely untouched', () => {
    const heldV59 = makeFixture({
      protocolDocument: candidateJevProtocolV59Document,
      held: [
        {
          symbol: 'NVDA',
          quantityAtoms: (100n * quantityScale).toString(),
          averageEntryPriceMicros: '100000000',
          marketPriceMicros: '105000000',
          stopPriceMicros: '98500000',
          stopLimitPriceMicros: '98300000',
          profitLimitPriceMicros: '115000000',
        },
      ],
    })
    const capV59 = entryCapacity({ protocol: heldV59.protocol, portfolio: heldV59.portfolio })!
    // V59 legacy formula: avgEntry (100) - stopPrice (98.50) = $1.50/sh * 100 = $150 held risk (375bp = $3,487.698 -> $3,337.698 remaining)
    expect(capV59.remainingOpenRiskMicros).toBe(OPEN_RISK_1X_MICROS - 150_000_000n)

    // V59 fundXenonEntry does NOT clip nominal ETF riskCap order below availableShares/requestedShares.
    const flatV59 = makeFixture({ protocolDocument: candidateJevProtocolV59Document, priceUsd: 100 })
    const flatCapV59 = entryCapacity({ protocol: flatV59.protocol, portfolio: flatV59.portfolio })!
    const order = makeManualOrder({
      symbol: 'QQQ',
      side: 'LONG',
      refPriceUsd: 100,
      notionalMicros: 43_402_460_000n,
      tag: 'P2_MID_ETF',
    })
    const fundedV59 = Result.getOrThrow(
      fundXenonEntry(
        {
          protocol: flatV59.protocol,
          snapshot: flatV59.snapshot,
          portfolio: flatV59.portfolio,
          ...(flatV59.observation.payload.equityShortEligibility === undefined
            ? {}
            : { equityShortEligibility: flatV59.observation.payload.equityShortEligibility }),
        },
        order,
        flatCapV59.availableSharesFor,
        {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: flatV59.minute,
          originatingMinute: flatV59.origin,
          originatingBarCloseMicros: usdToMicros(100),
        },
      ),
    )!
    expect(sharesOf(fundedV59)).toBe(433n) // 43_402_460_000 / 100_020_000 = 433
  })

  test('frozen executable receipt end-to-end (LONG and SHORT) enforces V60 stop budget, replays identically, and leaves central protocol hashes unchanged', async () => {
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('5845dbd8e1d26194ef1cc22a4309a5c0e34a6ffc97e223a7a386658f8387b056')
    expect(Result.getOrThrow(portfolioRiskPolicyHash(v60PortfolioRiskPolicy))).toBe(
      '8e76ec33f9bbaae10073c14d85d3b1694c6b5d7c126292da664d0990e63458dd',
    )
    expect(candidateJevProtocolV60Identity.protocolHash).toBe(
      '835bc6f24bb36e1e475cbd007d374d2f4730a9c49db31d084014cb13af38fe13',
    )

    for (const side of ['LONG', 'SHORT'] as const) {
      const originUsd = 100
      const driftedUsd = side === 'LONG' ? 100.2 : 99.8
      const fixture = makeFixture({
        minute: 181,
        originPriceUsd: originUsd,
        priceUsd: driftedUsd,
        shortAllowed: true,
        decliningP2: side === 'SHORT',
        barVolume: 100_000,
      })
      const batch = await buildBatch(fixture, TRIPLE_RISK_FLAGS)
      const target = Result.getOrThrow(
        decideJevEntry(
          {
            observation: fixture.observation.payload,
            batchPlan: batch.plan,
            batchResult: batch.batchResult,
            decidedAt: batch.decidedAt,
          },
          { featureFlags: TRIPLE_RISK_FLAGS },
        ),
      )
      expect(target.selectedSymbols).toHaveLength(1)
      const symbol = target.selectedSymbols[0]!
      const exitPlan = target.exitPolicy.plans[symbol]!
      const loss =
        'collateralMicros' in exitPlan
          ? -BigInt(exitPlan.estimatedStopPnlMicros)
          : BigInt(exitPlan.acquisitionCostMicros) - BigInt(exitPlan.estimatedStopNetMicros)
      expect(loss).toBeLessThanOrEqual(PER_ORDER_3X_MICROS)
      expect(loss).toBeLessThanOrEqual(OPEN_RISK_3X_MICROS)

      const pricing = fixture.makePricingSnapshot(
        target.selectedSymbols,
        new Date(Date.parse(batch.decidedAt) + 10).toISOString(),
      )
      const compiled = Result.getOrThrow(
        compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: TRIPLE_RISK_FLAGS }),
      )
      const doc = await buildExecDoc(fixture, compiled)
      expect(doc.dispatchable).toBe(true)
      expect(doc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)

      // Cold replay without Flipt reproduces target byte-for-byte.
      const replayedTarget = Result.getOrThrow(
        decideJevEntry(
          {
            observation: target.evidence.observation,
            batchPlan: target.evidence.batchPlan,
            batchResult: target.evidence.batchResult,
            decidedAt: target.evidence.decidedAt,
          },
          { featureFlags: TRIPLE_RISK_FLAGS },
        ),
      )
      expect(Result.getOrThrow(canonicalHashV1Result(replayedTarget))).toBe(
        Result.getOrThrow(canonicalHashV1Result(target)),
      )
      const replayedCompiled = Result.getOrThrow(compileJevEntry(target, fixture.snapshot, pricing))
      expect(Result.getOrThrow(canonicalHashV1Result(replayedCompiled))).toBe(
        Result.getOrThrow(canonicalHashV1Result(compiled)),
      )
    }
  })
})
