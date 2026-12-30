import { Effect, Result } from 'effect'
import { TestClock } from 'effect/testing'
import { OrderSide as BrokerOrderSide, OrderStatus as BrokerOrderStatus } from '../broker/alpaca/model'
import { BrokerEnvironment } from '../broker/identity'
import { CycleState } from '../cycle/model'
import { makeInitialCycle } from '../cycle/store/decisions'
import { DecisionConstruction } from '../decision-construction'
import { Authority, KillState } from '../execution/contracts'
import { legacyAuthorityStateSchemaVersion } from '../execution/legacy-wire'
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
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { provenance } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } from './batch'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { compileJevEntry, jevObservedP2BasisQuery, jevPricingQuery } from './runtime'
import type { SessionStoppedSide } from './session-stop-cooldown'
import { prepareJevTradingSignalBatch, type JevTradingSignalOptions } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { type V59XenonJevRequest } from './v59-xenon-jev-questions'
import { originatingXenonDecisionMinute } from './xenon-signals'

export const PAPER_ACCOUNT_EQUITY_MICROS = '93005280000' // $93,005.28
export const PAPER_ACCOUNT_BP_MICROS = '372021120000' // 4x DTBP ($372,021.12)
export const TRIPLE_RISK_FLAGS: BaynFeatureFlags = resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true })
export const OBSERVED_ON_FLAGS: BaynFeatureFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })
export const OBSERVED_OFF_FLAGS: BaynFeatureFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: false })
export const OBSERVED_TRIPLE_RISK_FLAGS: BaynFeatureFlags = { ...TRIPLE_RISK_FLAGS, xenonObservedRanking: true }

export interface HeldPositionSpec {
  readonly symbol: string
  readonly quantityAtoms: string // signed
  readonly marketPriceMicros: string
  readonly averageEntryPriceMicros?: string
  readonly stopPriceMicros: string
  readonly stopLimitPriceMicros: string
  readonly profitLimitPriceMicros: string
}

interface ScalePortfolioOptions {
  readonly equityMicros?: string
  readonly cashMicros?: string
  readonly buyingPowerMicros?: string
  readonly heldPositions?: readonly HeldPositionSpec[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly sessionStoppedSides?: readonly SessionStoppedSide[]
}

export interface ScaleFixtureOptions extends ScalePortfolioOptions {
  readonly minute?: number
  readonly shortAllowed?: boolean
  readonly trending?: boolean
  readonly decliningP2?: boolean
  readonly decliningStart?: number
  readonly graceCloses?: Readonly<Record<string, number>>
  readonly flatWithDrift?: 'up' | 'down'
  readonly closeAtMinute?: (symbol: string, minute: number, close: number) => number | null
  readonly barVolume?: number
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly quotePriceUsd?: number
  readonly initialHalfSpreadUsd?: number
}

export const normalizedXenonHoldings = (held: readonly HeldPositionSpec[], accountId: string, observedAt: string) => {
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
  return { positions, orders, protectionGroups: normalizedHeld?.protectionGroups }
}

const scalePortfolio = (
  basePortfolio: ReturnType<typeof xenonOpeningPortfolioAt>,
  observedAt: string,
  options: ScalePortfolioOptions,
) => {
  const accountId = basePortfolio.brokerState.account.accountId
  const equityMicros = options.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const cashMicros = options.cashMicros ?? equityMicros
  const buyingPowerMicros = options.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS

  const { positions, orders, protectionGroups } = normalizedXenonHoldings(
    options.heldPositions ?? [],
    accountId,
    observedAt,
  )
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
      ...(options.sessionStoppedSides === undefined || options.sessionStoppedSides.length === 0
        ? {}
        : { sessionStoppedSides: [...options.sessionStoppedSides] }),
    }),
  )
  return { portfolio, protectionGroups }
}

// Every leg of one basket sees the same market cut but a freshly reconciled portfolio.
export const prepareScaleWindow = (options: ScaleFixtureOptions = {}) => {
  const minute = options.minute ?? 1
  const document = options.protocolDocument ?? candidateJevProtocolV60Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const shortAllowed = options.shortAllowed ?? true
  const trending = options.trending ?? true
  const decliningP2 = options.decliningP2 ?? false
  const flatWithDrift = options.flatWithDrift
  const quotePriceUsd = options.quotePriceUsd ?? (decliningP2 ? 100.0 : 100.2)
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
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
  const rawBars = raw.bars.flatMap((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    let close = quotePriceUsd
    let openPx = bar.open
    if (decliningP2) {
      close = barMinute <= origin - 30 ? (options.decliningStart ?? 100.4) : 100.0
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
    if (options.closeAtMinute !== undefined) {
      const adjusted = options.closeAtMinute(bar.symbol, barMinute, close)
      if (adjusted === null) return []
      close = adjusted
    }
    if (minute > origin && barMinute === minute) close = options.graceCloses?.[bar.symbol] ?? close
    const high = Math.max(openPx, close) + 0.05
    const low = Math.min(openPx, close) - 0.05
    return {
      ...bar,
      open: openPx,
      close,
      high,
      low,
      vwap: Number(((high + low) / 2).toFixed(4)),
      volume: options.barVolume ?? 50_000,
    }
  })
  const initialHalfSpreadUsd = options.initialHalfSpreadUsd ?? 0.02
  const rawQuotes = raw.quotes.map((quote) => {
    const px =
      flatWithDrift !== undefined
        ? Number((100.0 + (flatWithDrift === 'up' ? 1 : -1) * 29 * 0.01).toFixed(2))
        : quotePriceUsd
    return {
      ...quote,
      bidPrice: Number((px - initialHalfSpreadUsd).toFixed(2)),
      askPrice: Number((px + initialHalfSpreadUsd).toFixed(2)),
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
  const makeBasisSnapshot = (
    pricingAt: string,
    overrides?: {
      readonly quoteFor?: (
        symbol: string,
        base: (typeof snapshot.latestQuotes)[string],
      ) => Partial<
        Pick<
          (typeof snapshot.latestQuotes)[string],
          'bidPrice' | 'askPrice' | 'bidSize' | 'askSize' | 'eventAt' | 'ingestedAt'
        >
      >
      readonly tradePriceFor?: (symbol: string) => number
    },
  ) => {
    const basisQuery = Result.getOrThrow(jevObservedP2BasisQuery(draft, protocol, calendar, pricingAt))
    const endMs = Date.parse(basisQuery.rangeEndAt)
    const pxDefault =
      flatWithDrift !== undefined
        ? Number((100.0 + (flatWithDrift === 'up' ? 1 : -1) * 29 * 0.01).toFixed(2))
        : quotePriceUsd
    const basisSymbols = basisQuery.symbols ?? basisQuery.universe
    let tradeOffset = 1
    const quotes = basisSymbols.map((symbol) => {
      const base = snapshot.latestQuotes[symbol]!
      const defaultEventAt = new Date(endMs).toISOString()
      const ov = overrides?.quoteFor?.(symbol, base)
      const eventAt = ov?.eventAt ?? defaultEventAt
      const ingestedAt = ov?.ingestedAt ?? eventAt
      return {
        ...base,
        eventAt,
        ingestedAt,
        bidPrice: ov?.bidPrice ?? Number((pxDefault - 0.02).toFixed(2)),
        askPrice: ov?.askPrice ?? Number((pxDefault + 0.02).toFixed(2)),
        bidSize: ov?.bidSize ?? 5_000,
        askSize: ov?.askSize ?? 5_000,
      }
    })
    const trades = basisSymbols.flatMap((symbol) => {
      const trade = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const px = overrides?.tradePriceFor?.(symbol) ?? pxDefault
      const print = (relativeMs: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...trade, sourceOffset: String(tradeOffset++), eventAt, ingestedAt: eventAt, price: px }
      }
      return [print(-2_000), print(100)]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, basisQuery).snapshot
  }

  return (balances: ScalePortfolioOptions = {}) => {
    const state = { ...options, ...balances }
    const { portfolio, protectionGroups } = scalePortfolio(basePortfolio, observedAt, state)
    const observation = Result.getOrThrow(
      makeJevObservation({
        cycleId: draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        xenonHistory,
        equityShortEligibility,
        ...(state.xenonFilledSymbols === undefined || state.xenonFilledSymbols.length === 0
          ? {}
          : { xenonFilledSymbols: [...state.xenonFilledSymbols] }),
      }),
    )
    const owned = Result.getOrThrow(ownJevObservation(observation.payload))
    return {
      snapshot,
      makePricingSnapshot,
      makeBasisSnapshot,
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
}

export const makeScaleFixture = (options?: ScaleFixtureOptions) => prepareScaleWindow(options)()

export interface BuildBatchResultOptions {
  readonly vetoSymbols?: ReadonlySet<string>
  readonly responseFor?: (symbol: string, request: V59XenonJevRequest) => unknown
  readonly signalOptions?: Omit<JevTradingSignalOptions, 'featureFlags'>
}

export const buildBatchResultForFixture = async (
  fixture: Pick<ReturnType<typeof makeScaleFixture>, 'observedAt' | 'protocol' | 'owned' | 'observation'>,
  featureFlags: BaynFeatureFlags = defaultBaynFeatureFlags,
  vetoOrOptions?: ReadonlySet<string> | BuildBatchResultOptions,
) => {
  const options: BuildBatchResultOptions =
    vetoOrOptions instanceof Set
      ? { vetoSymbols: vetoOrOptions }
      : ((vetoOrOptions as BuildBatchResultOptions | undefined) ?? {})
  const vetoSymbols = options.vetoSymbols ?? new Set<string>()
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  const prepared = Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
      ...options.signalOptions,
      featureFlags,
    }),
  )
  const { plan } = prepared
  const startedMs = Date.parse(fixture.observedAt)
  const requestsBySymbol = new Map<string, V59XenonJevRequest>()
  const responsesBySymbol = new Map<string, unknown>()
  const calledSymbols: string[] = []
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
        requestsBySymbol.set(candidate.symbol, v59Req)
        calledSymbols.push(candidate.symbol)
        const response = options.responseFor
          ? options.responseFor(candidate.symbol, v59Req)
          : makeV59Response(v59Req, vetoSymbols.has(candidate.symbol) ? { brokenTape: 0.95 } : undefined)
        responsesBySymbol.set(candidate.symbol, response)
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
  return {
    prepared,
    plan,
    batchResult,
    decidedAt,
    requestsBySymbol,
    responsesBySymbol,
    calledSymbols,
    evidence: {
      observation: fixture.observation.payload,
      batchPlan: JSON.parse(JSON.stringify(plan)) as typeof plan,
      batchResult,
      decidedAt,
    },
  }
}

export const buildAndDecodeExecutionDoc = async (
  fixture: Pick<
    ReturnType<typeof makeScaleFixture>,
    'draft' | 'portfolio' | 'protocol' | 'calendar' | 'sessionDate' | 'protectionGroups'
  >,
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
