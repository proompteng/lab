import { describe, expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { OrderSide as BrokerOrderSide, OrderStatus as BrokerOrderStatus } from '../broker/alpaca/model'
import { BrokerEnvironment } from '../broker/identity'
import { CycleState } from '../cycle/model'
import { makeInitialCycle } from '../cycle/store/decisions'
import { DecisionConstruction } from '../decision-construction'
import { Authority, KillState, RiskOutcome } from '../execution/contracts'
import { legacyAuthorityStateSchemaVersion } from '../execution/legacy-wire'
import { makeV8PaperExecutionRiskPolicy, strategyExecutionRiskPolicy } from '../execution/risk-policy'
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
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import type { XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
import { provenance } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } from './batch'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { compileJevEntry, jevPricingQuery } from './runtime'
import type { SessionStoppedSide } from './session-stop-cooldown'
import { prepareJevTradingSignalBatch, reproduceJevTradingSignalBatch } from './trading-signals'
import { v52CandidateSymbols } from './v47-equity-policy'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { lintV59XenonJevRequest, type V59XenonJevRequest } from './v59-xenon-jev-questions'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'

const PAPER_ACCOUNT_EQUITY_MICROS = '93005280000' // $93,005.28
const PAPER_ACCOUNT_BP_MICROS = '372021120000' // 4x DTBP ($372,021.12)
const V8_MAX_GROSS_AND_NET_MICROS = 278_717_000_000n // $278,717.00
const V8_MAX_ORDER_AND_SYMBOL_MICROS = 139_358_000_000n // $139,358.00
const TRIPLE_RISK_FLAGS: BaynFeatureFlags = resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true })

interface HeldPositionSpec {
  readonly symbol: string
  readonly quantityAtoms: string // signed
  readonly marketPriceMicros: string
  readonly averageEntryPriceMicros?: string
  readonly stopPriceMicros: string
  readonly stopLimitPriceMicros: string
  readonly profitLimitPriceMicros: string
}

interface ScaleFixtureOptions {
  readonly minute?: number
  readonly shortAllowed?: boolean
  readonly trending?: boolean
  readonly decliningP2?: boolean
  readonly flatWithDrift?: 'up' | 'down'
  readonly barVolume?: number
  readonly equityMicros?: string
  readonly cashMicros?: string
  readonly buyingPowerMicros?: string
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly heldPositions?: readonly HeldPositionSpec[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly sessionStoppedSides?: readonly SessionStoppedSide[]
  readonly quotePriceUsd?: number
}

const makeScaleFixture = (options?: ScaleFixtureOptions) => {
  const minute = options?.minute ?? 1
  const document = options?.protocolDocument ?? candidateJevProtocolV60Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const shortAllowed = options?.shortAllowed ?? true
  const trending = options?.trending ?? true
  const decliningP2 = options?.decliningP2 ?? false
  const flatWithDrift = options?.flatWithDrift
  const quotePriceUsd = options?.quotePriceUsd ?? (decliningP2 ? 100.0 : 100.2)
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const equityMicros = options?.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const cashMicros = options?.cashMicros ?? equityMicros
  const buyingPowerMicros = options?.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS

  const held = options?.heldPositions ?? []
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
              status: j === 0 ? BrokerOrderStatus.Held : BrokerOrderStatus.New,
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

  const orders =
    normalizedHeld !== undefined
      ? normalizedHeld.orderEvents
          .map((event) => ({
            ...event.order,
            schemaVersion: 'bayn.order.v3' as const,
          }))
          .toSorted((left, right) =>
            left.brokerOrderId < right.brokerOrderId ? -1 : left.brokerOrderId > right.brokerOrderId ? 1 : 0,
          )
      : []
  const protectionGroups = normalizedHeld?.protectionGroups
  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros,
      cashMicros,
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
      ...(options?.sessionStoppedSides === undefined || options.sessionStoppedSides.length === 0
        ? {}
        : { sessionStoppedSides: [...options.sessionStoppedSides] }),
    }),
  )
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )
  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    let close = quotePriceUsd
    let openPx = bar.open
    if (decliningP2) {
      close = barMinute <= origin - 30 ? 100.4 : 100.0
      openPx = close
    } else if (flatWithDrift !== undefined) {
      const sign = flatWithDrift === 'up' ? 1 : -1
      const symIdx = query.candidateSymbols.indexOf(bar.symbol)
      const spread = (symIdx - 8) * 0.05
      openPx = 100.0
      close = Number((100.0 + sign * Math.max(0, barMinute) * 0.01 + (barMinute === 0 ? spread : 0)).toFixed(4))
      if (barMinute === minute) close = Number((100.0 + sign * 29 * 0.01).toFixed(4))
    } else {
      close = Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : 100.2
    }
    const high = Math.max(openPx, close) + 0.05
    const low = Math.min(openPx, close) - 0.05
    return {
      ...bar,
      open: openPx,
      close,
      high,
      low,
      vwap: Number(((high + low) / 2).toFixed(4)),
      volume: options?.barVolume ?? 50_000,
    }
  })
  const rawQuotes = raw.quotes.map((quote) => {
    const px =
      flatWithDrift !== undefined
        ? Number((100.0 + (flatWithDrift === 'up' ? 1 : -1) * 29 * 0.01).toFixed(2))
        : quotePriceUsd
    return {
      ...quote,
      bidPrice: Number((px - 0.02).toFixed(2)),
      askPrice: Number((px + 0.02).toFixed(2)),
      bidSize: 5_000,
      askSize: 5_000,
    }
  })
  const rawTrades = raw.trades.map((trade) => {
    const px =
      flatWithDrift !== undefined
        ? Number((100.0 + (flatWithDrift === 'up' ? 1 : -1) * 29 * 0.01).toFixed(2))
        : quotePriceUsd
    return { ...trade, price: px }
  })
  const { snapshot } = streamingFixtureFromRaw(
    {
      ...raw,
      bars: rawBars,
      quotes: rawQuotes,
      trades: rawTrades,
    },
    query,
  )
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    shortAllowed,
    trending,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const makePricingSnapshot = (symbols: readonly string[], pricingAt: string) => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const endMs = Date.parse(pricingQuery.rangeEndAt)
    const px =
      flatWithDrift !== undefined
        ? Number((100.0 + (flatWithDrift === 'up' ? 1 : -1) * 29 * 0.01).toFixed(2))
        : quotePriceUsd
    const quotes = symbols.map((symbol) => {
      const quote = snapshot.latestQuotes[symbol]!
      const eventAt = new Date(endMs).toISOString()
      return {
        ...quote,
        eventAt,
        ingestedAt: eventAt,
        bidPrice: Number((px - 0.02).toFixed(2)),
        askPrice: Number((px + 0.02).toFixed(2)),
        bidSize: 5_000,
        askSize: 5_000,
      }
    })
    const trades = symbols.flatMap((symbol) => {
      const trade = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const print = (offset: number, relativeMs: number, price: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...trade, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price }
      }
      return [print(1, -2_000, px), print(2, 100, px)]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
  }
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
      ...(options?.xenonFilledSymbols === undefined || options.xenonFilledSymbols.length === 0
        ? {}
        : { xenonFilledSymbols: [...options.xenonFilledSymbols] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return {
    snapshot,
    makePricingSnapshot,
    observation,
    owned,
    portfolio,
    protocol,
    draft,
    observedAt,
    openMs,
    calendar,
    sessionDate,
    protectionGroups,
  }
}

const buildBatchResultForFixture = async (
  fixture: ReturnType<typeof makeScaleFixture>,
  featureFlags: BaynFeatureFlags = defaultBaynFeatureFlags,
  vetoSymbols: ReadonlySet<string> = new Set(),
) => {
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  const prepared = Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, { featureFlags }),
  )
  const { plan } = prepared
  const startedMs = Date.parse(fixture.observedAt)
  const candidates = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startedMs)
      const out = []
      for (const candidate of plan.candidates) {
        if (candidate.status === JevCandidatePlanStatus.Excluded) {
          out.push({ status: JevCandidateResultStatus.Excluded as const, symbol: candidate.symbol })
          continue
        }
        const req = candidate.request
        const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
        const v59Req = built.jevRequest as V59XenonJevRequest
        const response = makeV59Response(v59Req, vetoSymbols.has(candidate.symbol) ? { brokenTape: 0.95 } : undefined)
        const startedAt = new Date(startedMs + 10).toISOString()
        const completedAt = new Date(startedMs + 150).toISOString()
        const handoffMaterial = {
          schemaVersion: 'bayn.entry-handoff.v6' as const,
          requestId: req.requestId,
          inputHash: req.requestHash,
          visualRequestHash: built.chartHash,
          recordedAt: new Date(startedMs + 20).toISOString(),
          disposition: {
            status: 'READY' as const,
            jevRequest: v59Req,
            jevRequestHash: built.jevRequestHash,
          },
        }
        const handoff = {
          ...handoffMaterial,
          handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)),
        }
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
            startedAt,
            completedAt,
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

const buildAndDecodeExecutionDoc = async (
  fixture: ReturnType<typeof makeScaleFixture>,
  compiled: Result.Result.Success<ReturnType<typeof compileJevEntry>>,
  peakEquityMicros = fixture.portfolio.brokerState.account.equityMicros,
  dayStartEquityMicros = fixture.portfolio.brokerState.account.equityMicros,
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
      dayStartEquityMicros,
      peakEquityMicros,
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

interface ExecutedLeg {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly shares: bigint
  readonly filledShares: bigint
  readonly entryPriceMicros: bigint
  readonly notionalMicros: bigint
  readonly filledNotionalMicros: bigint
  readonly bpUsedMicros: bigint
  readonly cashMicrosBefore: bigint
  readonly target: Result.Result.Success<ReturnType<typeof decideJevEntry>>
  readonly doc: Awaited<ReturnType<typeof buildAndDecodeExecutionDoc>>
}

const executeBasketSequentially = async (input: {
  readonly baseOptions: ScaleFixtureOptions
  readonly maxLegs: number
  readonly vetoSymbols?: ReadonlySet<string>
  readonly featureFlags?: BaynFeatureFlags
  readonly trackCash?: boolean
  readonly peakEquityMicros?: string
  readonly dayStartEquityMicros?: string
  readonly partialFillRatioForLeg?: (
    legIndex: number,
    symbol: string,
  ) => { readonly num: bigint; readonly den: bigint } | undefined
  readonly partialFillSharesForLeg?: (legIndex: number, symbol: string, orderShares: bigint) => bigint | undefined
  readonly onAfterLeg?: (
    legIndex: number,
    executed: ExecutedLeg,
    state: { equityMicros: bigint; bpMicros: bigint; cashMicros: bigint },
  ) => {
    equityMicros: bigint
    bpMicros: bigint
    cashMicros?: bigint
  }
}) => {
  const flags = input.featureFlags ?? TRIPLE_RISK_FLAGS
  const trackCash = input.trackCash ?? false
  let equityMicros = BigInt(input.baseOptions.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS)
  let cashMicros = BigInt(input.baseOptions.cashMicros ?? equityMicros.toString())
  let bpMicros = BigInt(input.baseOptions.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS)
  const heldPositions: HeldPositionSpec[] = [...(input.baseOptions.heldPositions ?? [])]
  const filledSymbols: string[] = [...(input.baseOptions.xenonFilledSymbols ?? [])]
  const executed: ExecutedLeg[] = []

  for (let i = 0; i < input.maxLegs; i++) {
    const cashMicrosBefore = cashMicros
    const fixture = makeScaleFixture({
      ...input.baseOptions,
      equityMicros: equityMicros.toString(),
      cashMicros: cashMicros.toString(),
      buyingPowerMicros: bpMicros.toString(),
      heldPositions,
      xenonFilledSymbols: filledSymbols,
    })
    const batch = await buildBatchResultForFixture(fixture, flags, input.vetoSymbols)
    const target = Result.getOrThrow(
      decideJevEntry(
        {
          observation: fixture.observation.payload,
          batchPlan: batch.plan,
          batchResult: batch.batchResult,
          decidedAt: batch.decidedAt,
        },
        { featureFlags: flags },
      ),
    )
    if (target.selectedSymbols.length === 0) break
    expect(target.selectedSymbols).toHaveLength(1)
    const symbol = target.selectedSymbols[0]!
    const plan = target.exitPolicy.plans[symbol]!
    const isShort = 'minimumEntryPriceMicros' in plan.levels
    const side: 'LONG' | 'SHORT' = isShort ? 'SHORT' : 'LONG'
    const entryPriceMicros = BigInt(isShort ? plan.levels.minimumEntryPriceMicros : plan.levels.maximumEntryPriceMicros)
    const pricing = fixture.makePricingSnapshot(
      target.selectedSymbols,
      new Date(Date.parse(batch.decidedAt) + 10).toISOString(),
    )
    const compiled = Result.getOrThrow(compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: flags }))
    const doc = await buildAndDecodeExecutionDoc(
      fixture,
      compiled,
      input.peakEquityMicros ?? fixture.portfolio.brokerState.account.equityMicros,
      input.dayStartEquityMicros ?? fixture.portfolio.brokerState.account.equityMicros,
    )
    expect(doc.dispatchable).toBe(true)
    expect(doc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)

    const shares = BigInt(doc.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale
    const notionalMicros = shares * entryPriceMicros
    const orderBpUsedMicros =
      'collateralMicros' in plan
        ? BigInt(plan.collateralMicros) + (notionalMicros - BigInt(plan.saleNetProceedsMicros))
        : BigInt(plan.acquisitionCostMicros)
    const explicitPartial = input.partialFillSharesForLeg?.(i, symbol, shares)
    const ratioPartial = input.partialFillRatioForLeg?.(i, symbol)
    const filledShares =
      explicitPartial !== undefined
        ? explicitPartial
        : ratioPartial !== undefined
          ? (shares * ratioPartial.num) / ratioPartial.den
          : shares
    const filledNotionalMicros = filledShares * entryPriceMicros
    const bpUsedMicros = filledShares === shares ? orderBpUsedMicros : (orderBpUsedMicros * filledShares) / shares
    bpMicros -= bpUsedMicros
    if (trackCash) {
      cashMicros += isShort ? filledNotionalMicros : -filledNotionalMicros
    } else {
      cashMicros = equityMicros
    }
    if (filledShares > 0n) {
      const signedQty = isShort ? -(filledShares * quantityScale) : filledShares * quantityScale
      heldPositions.push({
        symbol,
        quantityAtoms: signedQty.toString(),
        marketPriceMicros: entryPriceMicros.toString(),
        stopPriceMicros: plan.levels.stopPriceMicros,
        stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
        profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
      })
      filledSymbols.push(symbol)
    }
    const leg: ExecutedLeg = {
      symbol,
      side,
      shares,
      filledShares,
      entryPriceMicros,
      notionalMicros,
      filledNotionalMicros,
      bpUsedMicros,
      cashMicrosBefore,
      target,
      doc,
    }
    executed.push(leg)
    if (input.onAfterLeg !== undefined) {
      const next = input.onAfterLeg(i, leg, { equityMicros, bpMicros, cashMicros })
      equityMicros = next.equityMicros
      bpMicros = next.bpMicros
      if (next.cashMicros !== undefined) cashMicros = next.cashMicros
    }
  }
  return { executed, remainingBpMicros: bpMicros, remainingCashMicros: cashMicros, heldPositions }
}

const plannedEnters = (fixture: ReturnType<typeof makeScaleFixture>): readonly XenonPlannedEnterOrder[] =>
  Result.getOrThrow(
    evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
  ).fullOriginatingOrders.filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')

const ratioDiff = (a: number, b: number) => Math.abs(a - b)

describe('Xenon v60 3x proportional basket funding', () => {
  test('observed ranking binds market facts to the rolling Jev wire request and cold plan', async () => {
    const baseOptions = { minute: 60, shortAllowed: false }
    const fixture = makeScaleFixture(baseOptions)
    const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
    const featureFlags = { ...TRIPLE_RISK_FLAGS, xenonObservedRanking: true }
    const options = { featureFlags, sessionFills: [] }
    const { plan } = Result.getOrThrow(
      prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, options),
    )
    const requested = plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(requested.length).toBeGreaterThan(0)
    for (const candidate of requested) {
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(candidate.request.request))
      expect(built.jevRequest.state).toMatchObject({
        candidate: {
          observedMarket: {
            minuteBars: 'COMPLETE',
            closeVsFiveMinuteVwap: 'UNAVAILABLE',
            closeVsBollingerBands: 'UNAVAILABLE',
            fastVsSlowEma: 'UNAVAILABLE',
            macdVsSignal: 'UNAVAILABLE',
          },
        },
      })
      expect(lintV59XenonJevRequest(built.jevRequest)).toEqual([])
    }
    const replay = (flags: BaynFeatureFlags) =>
      reproduceJevTradingSignalBatch(structuredClone(fixture.observation.payload), structuredClone(plan), {
        ...options,
        featureFlags: flags,
      })
    expect(Result.getOrThrow(replay(featureFlags)).batchId).toBe(plan.batchId)
    expect(Result.isFailure(replay(TRIPLE_RISK_FLAGS))).toBe(true)
    const scaled = await executeBasketSequentially({ baseOptions, featureFlags, maxLegs: 1 })
    const normal = await executeBasketSequentially({
      baseOptions,
      featureFlags: { ...featureFlags, xenonTripleRisk: false },
      maxLegs: 1,
    })
    expect(scaled.executed).toHaveLength(1)
    expect(normal.executed).toHaveLength(1)
    const first = scaled.executed[0]!
    const control = normal.executed[0]!
    expect(first.symbol).toBe(control.symbol)
    expect(first.shares).toBeGreaterThanOrEqual(3n * control.shares - 2n)
    expect(first.shares).toBeLessThanOrEqual(3n * control.shares + 2n)
    const decision = first.doc.strategyDecision
    expect(decision !== undefined && 'featureFlags' in decision && decision.featureFlags).toEqual({
      schemaVersion: 'bayn.jev-entry-feature-flags.v3',
      xenonObservedRanking: true,
      xenonTripleRisk: true,
    })
  })

  test('V8 paper risk policy constants match exact exposure ceilings', () => {
    const policy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy('acc-1', v52CandidateSymbols))
    expect(policy.maxGrossExposureMicros).toBe(V8_MAX_GROSS_AND_NET_MICROS.toString())
    expect(policy.maxNetExposureMicros).toBe(V8_MAX_GROSS_AND_NET_MICROS.toString())
    expect(policy.maxOrderNotionalMicros).toBe(V8_MAX_ORDER_AND_SYMBOL_MICROS.toString())
    expect(policy.maxSymbolExposureMicros).toBe(V8_MAX_ORDER_AND_SYMBOL_MICROS.toString())
  })

  test('F1 4-leg sequential basket clips proportionally before leg 1, funds all 4 legs, and preserves hedge ratio', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 1, shortAllowed: true, barVolume: 50_000 }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    expect(planned).toHaveLength(4)
    const plannedHedge = planned.find((o) => o.tag === 'F1_MEGA_HEDGE')!
    const plannedDirs = planned.filter((o) => o.tag !== 'F1_MEGA_HEDGE')
    const plannedTotalDir = plannedDirs.reduce((sum, o) => sum + o.notionalMicros, 0n)
    const plannedHedgeRatio = Number(plannedHedge.notionalMicros) / Number(plannedTotalDir)

    // Raw 3x F1 targets > $278,717 gross and > $372,021.12 BP.
    const rawGross = planned.reduce((sum, o) => sum + o.notionalMicros, 0n)
    expect(rawGross).toBeGreaterThan(V8_MAX_GROSS_AND_NET_MICROS)

    const { executed } = await executeBasketSequentially({ baseOptions: baseOpts, maxLegs: 4 })
    expect(executed).toHaveLength(4)
    expect(new Set(executed.map((l) => l.symbol))).toEqual(new Set(planned.map((o) => o.symbol)))

    const leg1Planned = planned.find((o) => o.symbol === executed[0]!.symbol)!
    expect(executed[0]!.notionalMicros).toBeLessThan(leg1Planned.notionalMicros)

    const totalGross = executed.reduce((sum, l) => sum + l.notionalMicros, 0n)
    const netSigned = executed.reduce((sum, l) => sum + (l.side === 'SHORT' ? -l.notionalMicros : l.notionalMicros), 0n)
    const absNet = netSigned < 0n ? -netSigned : netSigned
    const totalBp = executed.reduce((sum, l) => sum + l.bpUsedMicros, 0n)

    expect(totalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(absNet).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(totalBp).toBeLessThanOrEqual(BigInt(PAPER_ACCOUNT_BP_MICROS))
    // Uses the bulk of the $278,717 budget (no degenerate tiny clip).
    expect(totalGross).toBeGreaterThan(V8_MAX_GROSS_AND_NET_MICROS - 5_000_000_000n)

    const actualHedge = executed.find((l) => l.symbol === plannedHedge.symbol)!
    const actualTotalDir = executed
      .filter((l) => l.symbol !== plannedHedge.symbol)
      .reduce((s, l) => s + l.notionalMicros, 0n)
    const actualHedgeRatio = Number(actualHedge.notionalMicros) / Number(actualTotalDir)
    expect(ratioDiff(actualHedgeRatio, plannedHedgeRatio)).toBeLessThan(0.01)
  })

  test('P2 SHORT 3-leg basket (4.32x equity BP > 4x DTBP) clips proportionally before leg 1 and fills all 3 legs', async () => {
    const baseOpts: ScaleFixtureOptions = {
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      barVolume: 50_000,
    }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    expect(planned).toHaveLength(3)
    expect(planned.every((o) => o.side === 'SHORT')).toBe(true)
    const rawBp = planned.reduce((sum, o) => sum + (o.notionalMicros * 3n + 1n) / 2n, 0n)
    expect(rawBp).toBeGreaterThan(BigInt(PAPER_ACCOUNT_BP_MICROS))

    const { executed } = await executeBasketSequentially({ baseOptions: baseOpts, maxLegs: 3 })
    expect(executed).toHaveLength(3)
    expect(new Set(executed.map((l) => l.symbol))).toEqual(new Set(planned.map((o) => o.symbol)))

    const leg1Planned = planned.find((o) => o.symbol === executed[0]!.symbol)!
    expect(executed[0]!.notionalMicros).toBeLessThan(leg1Planned.notionalMicros)

    const totalBp = executed.reduce((sum, l) => sum + l.bpUsedMicros, 0n)
    const totalGross = executed.reduce((sum, l) => sum + l.notionalMicros, 0n)
    expect(totalBp).toBeLessThanOrEqual(BigInt(PAPER_ACCOUNT_BP_MICROS))
    expect(totalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    // Preserve leg-to-leg proportions within whole-share rounding.
    const plannedTotal = planned.reduce((sum, o) => sum + o.notionalMicros, 0n)
    const actualTotal = totalGross
    for (const leg of executed) {
      const p = planned.find((o) => o.symbol === leg.symbol)!
      expect(
        ratioDiff(Number(leg.notionalMicros) / Number(actualTotal), Number(p.notionalMicros) / Number(plannedTotal)),
      ).toBeLessThan(0.01)
    }
  })

  test('P2 LONG affordable 3-leg basket stays completely unclipped at exact 3x shares', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 180, shortAllowed: false, barVolume: 50_000 }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    expect(planned).toHaveLength(3)
    expect(planned.every((o) => o.side === 'LONG')).toBe(true)
    const rawGross = planned.reduce((sum, o) => sum + o.notionalMicros, 0n)
    expect(rawGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(rawGross).toBeLessThanOrEqual(BigInt(PAPER_ACCOUNT_BP_MICROS))

    const { executed } = await executeBasketSequentially({ baseOptions: baseOpts, maxLegs: 3 })
    expect(executed).toHaveLength(3)
    for (const leg of executed) {
      const p = planned.find((o) => o.symbol === leg.symbol)!
      expect(leg.shares).toBe(p.notionalMicros / leg.entryPriceMicros)
    }
  })

  test('min(3x actual equity, $278,717) caps F1 basket on both sides of the $92,905.67 kink', async () => {
    // High equity: $100,000 -> 3x = $300,000 > $278,717 -> capped at $278,717
    const highEq = await executeBasketSequentially({
      baseOptions: {
        minute: 1,
        shortAllowed: true,
        barVolume: 50_000,
        equityMicros: '100000000000',
        buyingPowerMicros: '400000000000',
      },
      maxLegs: 4,
    })
    expect(highEq.executed).toHaveLength(4)
    const highGross = highEq.executed.reduce((s, l) => s + l.notionalMicros, 0n)
    expect(highGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    for (const leg of highEq.executed) {
      expect(leg.notionalMicros).toBeLessThanOrEqual(V8_MAX_ORDER_AND_SYMBOL_MICROS)
    }

    // Low equity: $80,000 -> 3x = $240,000 < $278,717 -> capped at $240,000
    const lowEq = await executeBasketSequentially({
      baseOptions: {
        minute: 1,
        shortAllowed: true,
        barVolume: 50_000,
        equityMicros: '80000000000',
        buyingPowerMicros: '320000000000',
      },
      maxLegs: 4,
    })
    expect(lowEq.executed).toHaveLength(4)
    const lowGross = lowEq.executed.reduce((s, l) => s + l.notionalMicros, 0n)
    expect(lowGross).toBeLessThanOrEqual(240_000_000_000n)
  })

  test('F3_W1B at minute 29 clips ETF notional so held F3_W1A + ETF fits inside min(3x equity, $278,717)', async () => {
    const heldGrossTarget = 630n * 100_000_000n // $63,000 per leg x 3 = $189,000 gross
    const heldPositions: HeldPositionSpec[] = [
      {
        symbol: 'NVDA',
        quantityAtoms: (630n * quantityScale).toString(),
        marketPriceMicros: '100290000',
        stopPriceMicros: '97280000',
        stopLimitPriceMicros: '97040000',
        profitLimitPriceMicros: '115330000',
      },
      {
        symbol: 'AVGO',
        quantityAtoms: (630n * quantityScale).toString(),
        marketPriceMicros: '100290000',
        stopPriceMicros: '97280000',
        stopLimitPriceMicros: '97040000',
        profitLimitPriceMicros: '115330000',
      },
      {
        symbol: 'AAPL',
        quantityAtoms: (-(630n * quantityScale)).toString(),
        marketPriceMicros: '100290000',
        stopPriceMicros: '103300000',
        stopLimitPriceMicros: '103560000',
        profitLimitPriceMicros: '85250000',
      },
    ]
    const baseOpts: ScaleFixtureOptions = {
      minute: 29,
      shortAllowed: true,
      trending: false,
      flatWithDrift: 'down', // dAm = +1 -> LONG ETF so 2 held LONG + 1 held SHORT triggers no F3_W1B_DROP
      barVolume: 50_000,
      heldPositions,
      xenonFilledSymbols: [],
    }
    const fixture = makeScaleFixture(baseOpts)
    const planned = plannedEnters(fixture)
    const etfOrder = planned.find((o) => o.tag === 'F3_W1B_ETF')
    expect(etfOrder).toBeDefined()
    expect(heldGrossTarget * 3n + etfOrder!.notionalMicros).toBeGreaterThan(V8_MAX_GROSS_AND_NET_MICROS)

    const { executed } = await executeBasketSequentially({ baseOptions: baseOpts, maxLegs: 1 })
    expect(executed).toHaveLength(1)
    expect(executed[0]!.symbol).toBe(etfOrder!.symbol)
    expect(executed[0]!.notionalMicros).toBeLessThan(etfOrder!.notionalMicros)

    const heldGross = heldPositions.reduce((s, p) => {
      const qty = BigInt(p.quantityAtoms)
      const absQty = qty < 0n ? -qty : qty
      return s + (absQty * BigInt(p.marketPriceMicros)) / quantityScale
    }, 0n)
    expect(heldGross + executed[0]!.notionalMicros).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
  })

  test('held-fill matching prevents re-enlargement after capital increase and survives cold replay', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 1, shortAllowed: true, barVolume: 50_000 }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    let leg1Scale = 1
    let leg2Scale = 1

    const { executed } = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 2,
      onAfterLeg: (idx, leg) => {
        const p = planned.find((o) => o.symbol === leg.symbol)!
        if (idx === 0) {
          leg1Scale = Number(leg.notionalMicros) / Number(p.notionalMicros)
          // Artificially boost equity (+10%) and BP (+$200,000) between fills.
          return {
            equityMicros: 102_305_808_000n,
            bpMicros: 572_021_120_000n,
          }
        }
        leg2Scale = Number(leg.notionalMicros) / Number(p.notionalMicros)
        return { equityMicros: 102_305_808_000n, bpMicros: 572_021_120_000n }
      },
    })
    expect(executed).toHaveLength(2)
    expect(leg1Scale).toBeLessThan(0.8)
    // Leg 2 must NOT re-enlarge above Leg 1's held fill scale (within whole-share rounding).
    expect(leg2Scale).toBeLessThanOrEqual(leg1Scale + 0.015)

    // Cold-process replay from JSON with no Flipt service succeeds and fails closed on tampering.
    for (const leg of executed) {
      const serializedTarget = JSON.parse(JSON.stringify(leg.target))
      const decodedTarget = Result.getOrThrow(Schema.decodeUnknownResult(JevEntryTargetSchema)(serializedTarget))
      expect(Result.getOrThrow(canonicalHashV1Result(decodedTarget))).toBe(
        Result.getOrThrow(canonicalHashV1Result(leg.target)),
      )
      const tamperedTarget = { ...serializedTarget, featureFlags: { xenonTripleRisk: false } }
      expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema)(tamperedTarget))).toBe(true)

      const serializedDoc = JSON.parse(JSON.stringify(leg.doc))
      expect(Result.isSuccess(decodeExecutionDecisionDocument(serializedDoc))).toBe(true)
    }
  })

  test('F1 vetoed directional leg does not double-penalize remaining legs against filled post-veto hedge', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 1, shortAllowed: true, barVolume: 50_000 }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    const dirs = planned.filter((o) => o.tag !== 'F1_MEGA_HEDGE')
    const hedge = planned.find((o) => o.tag === 'F1_MEGA_HEDGE')!
    const vetoed = dirs[0]!
    const remainingDirs = dirs.filter((o) => o.symbol !== vetoed.symbol)
    const totalDirMicros = dirs.reduce((s, o) => s + o.notionalMicros, 0n)
    const remainingDirMicros = remainingDirs.reduce((s, o) => s + o.notionalMicros, 0n)

    const { executed } = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 3,
      vetoSymbols: new Set([vetoed.symbol]),
    })
    expect(executed).toHaveLength(3)
    expect(new Set(executed.map((l) => l.symbol))).toEqual(
      new Set([hedge.symbol, ...remainingDirs.map((o) => o.symbol)]),
    )

    const actualHedge = executed.find((l) => l.symbol === hedge.symbol)!
    const actualDirs = executed.filter((l) => l.symbol !== hedge.symbol)
    const actualDirTotal = actualDirs.reduce((s, l) => s + l.notionalMicros, 0n)
    const expectedPostVetoHedgeRatio =
      Number((hedge.notionalMicros * remainingDirMicros) / totalDirMicros) / Number(remainingDirMicros)
    const actualHedgeRatio = Number(actualHedge.notionalMicros) / Number(actualDirTotal)
    expect(ratioDiff(actualHedgeRatio, expectedPostVetoHedgeRatio)).toBeLessThan(0.01)

    const totalGross = executed.reduce((s, l) => s + l.notionalMicros, 0n)
    expect(totalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(totalGross).toBeGreaterThan(V8_MAX_GROSS_AND_NET_MICROS - 5_000_000_000n)
  })

  test('v59 and v60-1x remain completely unaffected', async () => {
    const v59Opts: ScaleFixtureOptions = {
      minute: 1,
      shortAllowed: true,
      barVolume: 50_000,
      protocolDocument: candidateJevProtocolV59Document,
    }
    const v59Fixture = makeScaleFixture(v59Opts)
    const v59BatchOff = await buildBatchResultForFixture(v59Fixture)
    const v59TargetOff = Result.getOrThrow(
      decideJevEntry(
        {
          observation: v59Fixture.observation.payload,
          batchPlan: v59BatchOff.plan,
          batchResult: v59BatchOff.batchResult,
          decidedAt: v59BatchOff.decidedAt,
        },
        { featureFlags: defaultBaynFeatureFlags },
      ),
    )
    const v59TargetOn = Result.getOrThrow(
      decideJevEntry(
        {
          observation: v59Fixture.observation.payload,
          batchPlan: v59BatchOff.plan,
          batchResult: v59BatchOff.batchResult,
          decidedAt: v59BatchOff.decidedAt,
        },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    const { featureFlags: _ignoredFlags, ...v59OnMaterial } = v59TargetOn
    const { evidence: _ignoredEvOff, ...v59OffNoEv } = v59TargetOff
    const { evidence: _ignoredEvOn, ...v59OnNoEv } = v59OnMaterial
    expect(Result.getOrThrow(canonicalHashV1Result(v59OnNoEv))).toBe(
      Result.getOrThrow(canonicalHashV1Result(v59OffNoEv)),
    )

    const v60Fixture = makeScaleFixture({ minute: 1, shortAllowed: true, barVolume: 50_000 })
    const v60Batch1x = await buildBatchResultForFixture(v60Fixture)
    const v60Default = Result.getOrThrow(
      decideJevEntry({
        observation: v60Fixture.observation.payload,
        batchPlan: v60Batch1x.plan,
        batchResult: v60Batch1x.batchResult,
        decidedAt: v60Batch1x.decidedAt,
      }),
    )
    const v60ExplicitOff = Result.getOrThrow(
      decideJevEntry(
        {
          observation: v60Fixture.observation.payload,
          batchPlan: v60Batch1x.plan,
          batchResult: v60Batch1x.batchResult,
          decidedAt: v60Batch1x.decidedAt,
        },
        { featureFlags: defaultBaynFeatureFlags },
      ),
    )
    expect(Result.getOrThrow(canonicalHashV1Result(v60ExplicitOff))).toBe(
      Result.getOrThrow(canonicalHashV1Result(v60Default)),
    )
  })

  test('1x realized leg 1 caps follow-on leg via heldCapPpb, while sequential actual 3x fills scale all 3 P2 LONG legs with negative margin cash', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 180, shortAllowed: false, barVolume: 50_000 }
    // Baseline 1x sequential run for exact reference share counts.
    const run1x = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 3,
      featureFlags: defaultBaynFeatureFlags,
      trackCash: true,
    })
    expect(run1x.executed).toHaveLength(3)
    const shares1xBySymbol = new Map(run1x.executed.map((leg) => [leg.symbol, leg.shares]))
    const leg1 = run1x.executed[0]!
    const leg1Plan = leg1.target.exitPolicy.plans[leg1.symbol]!

    // Replaying a historical v59-like snapshot where Leg 1 actually filled at 1x caps follow-on Leg 2 at ~1x via heldCapPpb.
    const replayWith1xLeg1 = await executeBasketSequentially({
      baseOptions: {
        ...baseOpts,
        cashMicros: (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) - leg1.notionalMicros).toString(),
        buyingPowerMicros: (BigInt(PAPER_ACCOUNT_BP_MICROS) - leg1.bpUsedMicros).toString(),
        heldPositions: [
          {
            symbol: leg1.symbol,
            quantityAtoms: (leg1.shares * quantityScale).toString(),
            marketPriceMicros: leg1.entryPriceMicros.toString(),
            stopPriceMicros: leg1Plan.levels.stopPriceMicros,
            stopLimitPriceMicros: leg1Plan.levels.stopLimitPriceMicros,
            profitLimitPriceMicros: leg1Plan.levels.profitLimitPriceMicros,
          },
        ],
        xenonFilledSymbols: [leg1.symbol],
      },
      maxLegs: 1,
      trackCash: true,
    })
    expect(replayWith1xLeg1.executed).toHaveLength(1)
    const cappedFollowOn = replayWith1xLeg1.executed[0]!
    const ref1xFollowOn = shares1xBySymbol.get(cappedFollowOn.symbol)!
    expect(cappedFollowOn.shares).toBeLessThanOrEqual(ref1xFollowOn + 1n)
    expect(cappedFollowOn.shares).toBeGreaterThanOrEqual(ref1xFollowOn - 1n)

    // True sequential 3x execution with fresh 3x inputs per leg and negative margin cash after leg 1 & leg 2 buys.
    const run3x = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 3,
      trackCash: true,
    })
    expect(run3x.executed).toHaveLength(3)
    expect(new Set(run3x.executed.map((l) => l.symbol))).toEqual(new Set(run1x.executed.map((l) => l.symbol)))
    // Margin cash must go negative on follow-on LONG legs without blocking or shrinking 3x sizing.
    expect(run3x.executed[0]!.cashMicrosBefore).toBe(BigInt(PAPER_ACCOUNT_EQUITY_MICROS))
    expect(run3x.executed[1]!.cashMicrosBefore).toBeLessThan(0n)
    expect(run3x.executed[2]!.cashMicrosBefore).toBeLessThan(run3x.executed[1]!.cashMicrosBefore)

    for (const leg of run3x.executed) {
      const ref1x = shares1xBySymbol.get(leg.symbol)!
      expect(leg.shares).toBeGreaterThanOrEqual(ref1x * 3n - 1n)
      expect(leg.shares).toBeLessThanOrEqual(ref1x * 3n + 1n)
    }
    const totalGross = run3x.executed.reduce((s, l) => s + l.notionalMicros, 0n)
    const totalBp = run3x.executed.reduce((s, l) => s + l.bpUsedMicros, 0n)
    expect(totalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(totalBp).toBeLessThanOrEqual(BigInt(PAPER_ACCOUNT_BP_MICROS))
  }, 20_000)

  test('F3_W1A 4-leg sequential 2L+2S basket executes all 4 legs at 3x with realistic mixed cash swings', async () => {
    const baseOpts: ScaleFixtureOptions = {
      minute: 1,
      shortAllowed: true,
      trending: false,
      flatWithDrift: 'up',
      barVolume: 50_000,
    }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    expect(planned).toHaveLength(4)
    expect(planned.filter((o) => o.tag === 'F3_W1A_L')).toHaveLength(2)
    expect(planned.filter((o) => o.tag === 'F3_W1A_S')).toHaveLength(2)

    const { executed } = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 4,
      trackCash: true,
    })
    expect(executed).toHaveLength(4)
    expect(new Set(executed.map((l) => l.symbol))).toEqual(new Set(planned.map((o) => o.symbol)))
    expect(executed.filter((l) => l.side === 'LONG')).toHaveLength(2)
    expect(executed.filter((l) => l.side === 'SHORT')).toHaveLength(2)

    const perOrderBudgetMicros = (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 210n) / 10_000n
    for (const [idx, leg] of executed.entries()) {
      const p = planned.find((o) => o.symbol === leg.symbol)!
      const exitPlan = leg.target.exitPolicy.plans[leg.symbol]!
      const stopLimitMicros = BigInt(exitPlan.levels.stopLimitPriceMicros)
      const perShareStopLimitMicros =
        leg.side === 'SHORT' ? stopLimitMicros - leg.entryPriceMicros : leg.entryPriceMicros - stopLimitMicros
      const conservativeLossMicros =
        'collateralMicros' in exitPlan
          ? -BigInt(exitPlan.estimatedStopPnlMicros)
          : BigInt(exitPlan.acquisitionCostMicros) - BigInt(exitPlan.estimatedStopNetMicros)
      const nominalShares = p.notionalMicros / leg.entryPriceMicros
      expect(leg.shares).toBeGreaterThan(0n)
      expect(leg.shares).toBeLessThanOrEqual(nominalShares)
      expect(conservativeLossMicros).toBeLessThanOrEqual(perOrderBudgetMicros)
      if (idx === 0) {
        // Leg 1 hits exact maximal integer sizing at the 210bp per-order stop-limit budget (SMH LONG: 604 vs nominal 628).
        expect(conservativeLossMicros + perShareStopLimitMicros).toBeGreaterThan(perOrderBudgetMicros)
      } else {
        // Follow-on legs stay balanced via heldCapPpb at >= 99% of the per-order budget without overspending.
        expect(leg.shares).toBeLessThanOrEqual(executed[0]!.shares)
        expect(conservativeLossMicros).toBeGreaterThan((perOrderBudgetMicros * 99n) / 100n)
      }
    }
    const totalGross = executed.reduce((s, l) => s + l.notionalMicros, 0n)
    const netSigned = executed.reduce((s, l) => s + (l.side === 'SHORT' ? -l.notionalMicros : l.notionalMicros), 0n)
    const absNet = netSigned < 0n ? -netSigned : netSigned
    const totalBp = executed.reduce((s, l) => s + l.bpUsedMicros, 0n)
    expect(totalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(absNet).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(totalBp).toBeLessThanOrEqual(BigInt(PAPER_ACCOUNT_BP_MICROS))
  })

  test('variable cash and tight buying power (2.2x equity) plus mid-sequence equity drop clip P2 baskets cleanly inside V8 caps', async () => {
    const tightBp = ((BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 22n) / 10n).toString() // ~$204.6k BP

    // P2 LONG under tight 2.2x BP with negative margin cash after leg 1 and a -$1,500 equity mark drop.
    const longOpts: ScaleFixtureOptions = {
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      buyingPowerMicros: tightBp,
    }
    const longPlanned = plannedEnters(makeScaleFixture(longOpts))
    expect(longPlanned).toHaveLength(3)
    const longRun = await executeBasketSequentially({
      baseOptions: longOpts,
      maxLegs: 3,
      trackCash: true,
      onAfterLeg: (idx, _leg, state) => {
        if (idx === 0) {
          const droppedEq = state.equityMicros - 1_500_000_000n
          // Mark-to-market drop also shrinks remaining BP by 4x the equity loss (clamped non-negative).
          const droppedBp = state.bpMicros > 6_000_000_000n ? state.bpMicros - 6_000_000_000n : 0n
          return { equityMicros: droppedEq, bpMicros: droppedBp, cashMicros: state.cashMicros }
        }
        return { equityMicros: state.equityMicros, bpMicros: state.bpMicros, cashMicros: state.cashMicros }
      },
    })
    expect(longRun.executed).toHaveLength(3)
    expect(longRun.executed[0]!.notionalMicros).toBeLessThan(
      longPlanned.find((o) => o.symbol === longRun.executed[0]!.symbol)!.notionalMicros,
    )
    // Leg 1 ($82.5k) leaves positive cash (~$10.5k); Leg 2 pushes margin cash negative (~-$72k).
    expect(longRun.executed[1]!.cashMicrosBefore).toBeGreaterThan(0n)
    expect(longRun.executed[2]!.cashMicrosBefore).toBeLessThan(0n)
    const longTotalBp = longRun.executed.reduce((s, l) => s + l.bpUsedMicros, 0n)
    const longTotalGross = longRun.executed.reduce((s, l) => s + l.notionalMicros, 0n)
    expect(longTotalBp).toBeLessThanOrEqual(BigInt(tightBp))
    expect(longTotalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)

    // P2 SHORT under tight 2.2x BP (150% Reg-T collateral binds even tighter; cash rises from short sale proceeds).
    const shortOpts: ScaleFixtureOptions = {
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      barVolume: 50_000,
      buyingPowerMicros: tightBp,
    }
    const shortPlanned = plannedEnters(makeScaleFixture(shortOpts))
    expect(shortPlanned).toHaveLength(3)
    expect(shortPlanned.every((o) => o.side === 'SHORT')).toBe(true)
    const shortRun = await executeBasketSequentially({
      baseOptions: shortOpts,
      maxLegs: 3,
      trackCash: true,
    })
    expect(shortRun.executed).toHaveLength(3)
    expect(shortRun.executed[1]!.cashMicrosBefore).toBeGreaterThan(BigInt(PAPER_ACCOUNT_EQUITY_MICROS))
    const shortTotalBp = shortRun.executed.reduce((s, l) => s + l.bpUsedMicros, 0n)
    const shortTotalGross = shortRun.executed.reduce((s, l) => s + l.notionalMicros, 0n)
    expect(shortTotalBp).toBeLessThanOrEqual(BigInt(tightBp))
    expect(shortTotalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    const shortPlannedTotal = shortPlanned.reduce((s, o) => s + o.notionalMicros, 0n)
    for (const leg of shortRun.executed) {
      const p = shortPlanned.find((o) => o.symbol === leg.symbol)!
      expect(
        ratioDiff(
          Number(leg.notionalMicros) / Number(shortTotalGross),
          Number(p.notionalMicros) / Number(shortPlannedTotal),
        ),
      ).toBeLessThan(0.015)
    }
  }, 20_000)

  test('post-stop cooldown blocks stopped P2 leg and surviving legs reenter at full 3x with preserved peak equity', async () => {
    const window1Opts: ScaleFixtureOptions = { minute: 60, shortAllowed: false, barVolume: 50_000 }
    const w1Fixture = makeScaleFixture(window1Opts)
    const w1 = await executeBasketSequentially({
      baseOptions: window1Opts,
      maxLegs: 3,
      trackCash: true,
    })
    expect(w1.executed).toHaveLength(3)
    const stoppedSymbol = w1.executed[0]!.symbol
    const stoppedAt = new Date(w1Fixture.openMs + 70 * 60_000).toISOString()

    // Simulate post-loss flat account (-$2,200) while preserving historical peak equity ($100,080.975).
    const postLossEquity = BigInt(PAPER_ACCOUNT_EQUITY_MICROS) - 2_200_000_000n
    const postLossBp = postLossEquity * 4n
    const peakEquityMicros = '100080975000'
    const window2Opts: ScaleFixtureOptions = {
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      equityMicros: postLossEquity.toString(),
      cashMicros: postLossEquity.toString(),
      buyingPowerMicros: postLossBp.toString(),
      sessionStoppedSides: [{ symbol: stoppedSymbol, side: 'LONG', stoppedAt }],
    }
    const w2Ref1xDrawdownCapped = await executeBasketSequentially({
      baseOptions: window2Opts,
      maxLegs: 3,
      featureFlags: defaultBaynFeatureFlags,
      trackCash: true,
      peakEquityMicros,
      dayStartEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
    })
    const w2Ref1xUnconstrained = await executeBasketSequentially({
      baseOptions: window2Opts,
      maxLegs: 3,
      featureFlags: defaultBaynFeatureFlags,
      trackCash: true,
    })
    const w2Ref1xBySymbol = new Map(w2Ref1xUnconstrained.executed.map((l) => [l.symbol, l.shares]))
    expect(w2Ref1xBySymbol.has(stoppedSymbol)).toBe(false)
    // Under V7's $10k drawdown cap with $9,275.695 drawdown, leg 2 is clipped well below unconstrained 1x.
    expect(w2Ref1xDrawdownCapped.executed).toHaveLength(2)
    expect(w2Ref1xDrawdownCapped.executed[1]!.shares).toBeLessThan(
      w2Ref1xBySymbol.get(w2Ref1xDrawdownCapped.executed[1]!.symbol)!,
    )

    const w2 = await executeBasketSequentially({
      baseOptions: window2Opts,
      maxLegs: 3,
      trackCash: true,
      peakEquityMicros,
      dayStartEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
    })
    expect(w2.executed.map((l) => l.symbol)).not.toContain(stoppedSymbol)
    expect(w2.executed.length).toBe(2)
    expect(w2.executed[1]!.cashMicrosBefore).toBeLessThan(0n)
    // Under V8's $16,867.37 drawdown cap, both surviving legs reenter at exact unclipped 3x.
    for (const leg of w2.executed) {
      const ref1x = w2Ref1xBySymbol.get(leg.symbol)!
      expect(leg.shares).toBeGreaterThanOrEqual(ref1x * 3n - 1n)
      expect(leg.shares).toBeLessThanOrEqual(ref1x * 3n + 1n)
    }
  }, 20_000)

  test('post-stop cooldown with shortAllowed=true rejects stopped LONG leg in fundXenonEntry and rescales F1 hedge proportionally', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 1, shortAllowed: true, barVolume: 50_000 }
    const fixture = makeScaleFixture(baseOpts)
    const planned = plannedEnters(fixture)
    const dirs = planned.filter((o) => o.tag !== 'F1_MEGA_HEDGE')
    const hedge = planned.find((o) => o.tag === 'F1_MEGA_HEDGE')!
    const stoppedDir = dirs[0]!
    const stoppedAt = new Date(fixture.openMs + 30_000).toISOString()
    const cooledOpts: ScaleFixtureOptions = {
      ...baseOpts,
      sessionStoppedSides: [{ symbol: stoppedDir.symbol, side: stoppedDir.side, stoppedAt }],
    }
    const { executed } = await executeBasketSequentially({
      baseOptions: cooledOpts,
      maxLegs: 4,
      trackCash: true,
    })
    expect(executed.map((l) => l.symbol)).not.toContain(stoppedDir.symbol)
    expect(executed).toHaveLength(3)
    const remainingDirs = dirs.filter((o) => o.symbol !== stoppedDir.symbol)
    expect(new Set(executed.map((l) => l.symbol))).toEqual(
      new Set([hedge.symbol, ...remainingDirs.map((o) => o.symbol)]),
    )
    const totalDirMicros = dirs.reduce((s, o) => s + o.notionalMicros, 0n)
    const remainingDirMicros = remainingDirs.reduce((s, o) => s + o.notionalMicros, 0n)
    const actualHedge = executed.find((l) => l.symbol === hedge.symbol)!
    const actualDirTotal = executed.filter((l) => l.symbol !== hedge.symbol).reduce((s, l) => s + l.notionalMicros, 0n)
    const expectedHedgeRatio =
      Number((hedge.notionalMicros * remainingDirMicros) / totalDirMicros) / Number(remainingDirMicros)
    expect(ratioDiff(Number(actualHedge.notionalMicros) / Number(actualDirTotal), expectedHedgeRatio)).toBeLessThan(
      0.01,
    )
    const totalGross = executed.reduce((s, l) => s + l.notionalMicros, 0n)
    expect(totalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
  })

  test('50% partial fill on F1_MEGA_HEDGE proportionally scales remaining 3 directional legs to preserve hedge ratio', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 1, shortAllowed: true, barVolume: 50_000 }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    const plannedHedge = planned.find((o) => o.tag === 'F1_MEGA_HEDGE')!
    const plannedDirs = planned.filter((o) => o.tag !== 'F1_MEGA_HEDGE')
    const plannedHedgeRatio =
      Number(plannedHedge.notionalMicros) / Number(plannedDirs.reduce((s, o) => s + o.notionalMicros, 0n))

    const { executed } = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 4,
      trackCash: true,
      partialFillRatioForLeg: (legIndex) => (legIndex === 0 ? { num: 1n, den: 2n } : undefined),
    })
    expect(executed).toHaveLength(4)
    expect(executed[0]!.symbol).toBe(plannedHedge.symbol)
    expect(executed[0]!.filledShares).toBe(executed[0]!.shares / 2n)

    const realizedHedgeNotional = executed[0]!.filledNotionalMicros
    const realizedDirNotional = executed.slice(1).reduce((s, l) => s + l.filledNotionalMicros, 0n)
    expect(ratioDiff(Number(realizedHedgeNotional) / Number(realizedDirNotional), plannedHedgeRatio)).toBeLessThan(0.01)

    const totalRealizedGross = realizedHedgeNotional + realizedDirNotional
    expect(totalRealizedGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    // Proportional down-scaling should track ~50% of the V8-capped basket, not re-inflate to full gross.
    expect(totalRealizedGross).toBeLessThan(V8_MAX_GROSS_AND_NET_MICROS / 2n + 5_000_000_000n)
  })

  test('50% partial fill on P2_MID leg 1 proportionally scales legs 2 and 3, and tiny 1-share partial fill fails closed', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 180, shortAllowed: false, barVolume: 50_000 }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    expect(planned).toHaveLength(3)

    const partial50 = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 3,
      trackCash: true,
      partialFillRatioForLeg: (legIndex) => (legIndex === 0 ? { num: 1n, den: 2n } : undefined),
    })
    expect(partial50.executed).toHaveLength(3)
    const leg1Planned = planned.find((o) => o.symbol === partial50.executed[0]!.symbol)!
    const leg1Ratio = Number(partial50.executed[0]!.filledNotionalMicros) / Number(leg1Planned.notionalMicros)
    expect(leg1Ratio).toBeCloseTo(0.5, 1)
    for (const leg of partial50.executed.slice(1)) {
      const p = planned.find((o) => o.symbol === leg.symbol)!
      const legRatio = Number(leg.filledNotionalMicros) / Number(p.notionalMicros)
      expect(ratioDiff(legRatio, leg1Ratio)).toBeLessThan(0.015)
    }

    // Tiny 1-share partial fill scales follow-on legs below 1 share and fails closed cleanly.
    const tiny = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 3,
      trackCash: true,
      partialFillSharesForLeg: (legIndex) => (legIndex === 0 ? 1n : undefined),
    })
    expect(tiny.executed).toHaveLength(1)
    expect(tiny.executed[0]!.filledShares).toBe(1n)
  }, 20_000)

  test('follow-on 3x leg rejects stale 1x featureFlags on compileJevEntry and tampered target decode while fresh 3x inputs stay 3x', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 180, shortAllowed: false, barVolume: 50_000 }
    const run = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 2,
      trackCash: true,
    })
    expect(run.executed).toHaveLength(2)
    const leg2 = run.executed[1]!
    expect(leg2.target.schemaVersion === 'bayn.jev-entry-target.v7' && leg2.target.featureFlags?.xenonTripleRisk).toBe(
      true,
    )

    // Rebuilding fresh fixture matching leg 2's observed observation to test stale 1x compileJevEntry rejection.
    const leg1 = run.executed[0]!
    const leg1Plan = leg1.target.exitPolicy.plans[leg1.symbol]!
    const leg2Fixture = makeScaleFixture({
      ...baseOpts,
      cashMicros: leg2.cashMicrosBefore.toString(),
      buyingPowerMicros: (BigInt(PAPER_ACCOUNT_BP_MICROS) - leg1.bpUsedMicros).toString(),
      heldPositions: [
        {
          symbol: leg1.symbol,
          quantityAtoms: (leg1.shares * quantityScale).toString(),
          marketPriceMicros: leg1.entryPriceMicros.toString(),
          stopPriceMicros: leg1Plan.levels.stopPriceMicros,
          stopLimitPriceMicros: leg1Plan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: leg1Plan.levels.profitLimitPriceMicros,
        },
      ],
      xenonFilledSymbols: [leg1.symbol],
    })
    const leg2Pricing = leg2Fixture.makePricingSnapshot(
      leg2.target.selectedSymbols,
      new Date(Date.parse(leg2.target.decidedAt) + 10).toISOString(),
    )
    const staleCompile = compileJevEntry(leg2.target, leg2Fixture.snapshot, leg2Pricing, {
      featureFlags: defaultBaynFeatureFlags,
    })
    expect(Result.isFailure(staleCompile)).toBe(true)

    const serialized = JSON.parse(JSON.stringify(leg2.target))
    const tampered = { ...serialized, featureFlags: { xenonTripleRisk: false } }
    expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema)(tampered))).toBe(true)
  })
})
