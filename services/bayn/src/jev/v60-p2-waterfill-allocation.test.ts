import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { OrderSide as BrokerOrderSide, OrderStatus as BrokerOrderStatus } from '../broker/alpaca/model'
import { RiskOutcome } from '../execution/contracts'
import { defaultBaynFeatureFlags, type BaynFeatureFlags } from '../feature-flags'
import { canonicalHashV1Result } from '../hash'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { normalizeSnapshot } from '../reconciliation/broker-normalization'
import { normalizationFixture } from '../reconciliation/broker-normalization.test-support'
import { reconciledProtectionActivity } from '../execution/reconciled-protection-orders'
import { decodeExecutionDecisionDocument } from '../shadow-decision-contract'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { usdToMicros, type XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { entryCapacity } from './entry-capacity'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { portfolioRiskPolicyHash } from './portfolio-risk-allocator'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { v60EquityPolicyHash } from './protocol-schema'
import { compileJevEntry, jevPricingQuery } from './runtime'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'
import { v60PortfolioRiskPolicy } from './v47-equity-policy'
import { v8PaperLimits } from '../risk/paper-limits'
import { evaluateSessionDrawdownState } from '../execution/mutation-authority/bracket-risk'
import { selectFundedXenonBasket } from './xenon-basket'
import {
  allocateV60P2WaterfillShares,
  causalV60P2CostAdjustedScoreMicros,
  computeV60P2LegAllocationWeight,
  conservativeXenonEntryEconomics,
  maxExecutableV60Shares,
  V60_P2_BPS_MICROS,
  V60_P2_MAX_ALLOCATION_WEIGHT_MICROS,
  V60_P2_MIN_ALLOCATION_WEIGHT_MICROS,
} from './xenon-economics'
import {
  canFundV60ObservedOrder,
  fundXenonEntry,
  priceXenonEntry,
  v60HeldP2ScaleCapPpb,
  type FundedXenonEntry,
} from './xenon-orders'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  OBSERVED_TRIPLE_RISK_FLAGS,
  PAPER_ACCOUNT_BP_MICROS,
  PAPER_ACCOUNT_EQUITY_MICROS,
  TRIPLE_RISK_FLAGS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'

const HIGH_QUALITY = {
  catalyst: 0.96,
  excursion: 0.95,
  exhaustionChase: 0.03,
  adverseReversal: 0.03,
  brokenTape: 0.02,
  scoreProbs: { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 },
} as const

interface WaterfillFixtureOptions {
  readonly minute?: number
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly equityMicros?: string
  readonly cashMicros?: string
  readonly buyingPowerMicros?: string
  readonly shortAllowed?: boolean
  readonly priceFor?: (symbol: string) => number
  readonly retFor?: (symbol: string) => number
  readonly volumeFor?: (symbol: string) => number
  readonly bidSizeFor?: (symbol: string) => number
  readonly askSizeFor?: (symbol: string) => number
  readonly spreadHalfFor?: (symbol: string, close: number) => number
  readonly held?: readonly HeldPositionSpec[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly xenonFilledWaterfillQuantities?: Readonly<Record<string, string>>
  readonly tradePriceFor?: (symbol: string, close: number) => number
  readonly highWaterEquityMicros?: string
}

const makeWaterfillFixture = (options: WaterfillFixtureOptions = {}) => {
  const minute = options.minute ?? 180
  const document = options.protocolDocument ?? candidateJevProtocolV60Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const startMin = Math.max(0, origin - 30)
  const equityMicros = options.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const cashMicros = options.cashMicros ?? equityMicros
  const buyingPowerMicros = options.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS
  const shortAllowed = options.shortAllowed ?? true
  const priceFor = options.priceFor ?? (() => 100)
  const retFor = options.retFor ?? (() => -15)
  const volumeFor = options.volumeFor ?? (() => 50_000)
  const bidSizeFor = options.bidSizeFor ?? (() => 5_000)
  const askSizeFor = options.askSizeFor ?? (() => 5_000)
  const spreadHalfFor =
    options.spreadHalfFor ?? ((_symbol, close) => Math.max(0.01, Number((close * 0.0001).toFixed(2))))
  const held = options.held ?? []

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
      return {
        schemaVersion: 'bayn.position.v2' as const,
        accountId,
        symbol: p.symbol,
        quantityAtoms: p.quantityAtoms,
        averageEntryPriceMicros: avgEntry.toString(),
        costBasisMicros: ((qty * avgEntry) / quantityScale).toString(),
        marketPriceMicros: p.marketPriceMicros,
        marketValueMicros: ((qty * price) / quantityScale).toString(),
        unrealizedPnlMicros: ((qty * (price - avgEntry)) / quantityScale).toString(),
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
              status: j === 0 ? (p.stopStatus ?? BrokerOrderStatus.Held) : (p.profitStatus ?? BrokerOrderStatus.New),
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
          .map((event) => ({ ...event.order, schemaVersion: 'bayn.order.v3' as const }))
          .toSorted((a, b) => (a.brokerOrderId < b.brokerOrderId ? -1 : a.brokerOrderId > b.brokerOrderId ? 1 : 0))
      : []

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
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      brokerState,
      ...(document.schemaVersion === 'bayn.jev.protocol.v60' && normalizedHeld?.protectionGroups !== undefined
        ? reconciledProtectionActivity({ brokerState, protectionGroups: normalizedHeld.protectionGroups })
        : {}),
      ...(document.schemaVersion === 'bayn.jev.protocol.v60' && options.highWaterEquityMicros !== undefined
        ? {
            entryRiskBudget: {
              sessionDrawdown: {
                highWaterEquityMicros: options.highWaterEquityMicros,
                maxDrawdownBpsFloor: 0,
                priorDenial: false,
              },
              dayStartEquityMicros: options.highWaterEquityMicros,
              peakEquityMicros: options.highWaterEquityMicros,
              maxDailyLossMicros: v8PaperLimits.maxDailyLossMicros.toString(),
              maxDrawdownMicros: v8PaperLimits.maxDrawdownMicros.toString(),
              lastEquityMicros: equityMicros,
            },
          }
        : {}),
      concurrentDisjointPositions: true,
    }),
  )

  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )

  const closeAt = (symbol: string, barMinute: number): number => {
    const basePx = priceFor(symbol)
    const retBps = retFor(symbol)
    if (barMinute <= startMin) return basePx
    const frac = Math.min(1, Math.max(0, (barMinute - startMin) / Math.max(1, origin - startMin)))
    const symIdx = query.candidateSymbols.indexOf(symbol)
    const step = barMinute - startMin
    const pulse = symIdx >= 0 && step === 1 + symIdx && barMinute < origin ? basePx * 0.0005 : 0
    return Number((basePx * (1 + (retBps * frac) / 10_000) + pulse).toFixed(4))
  }

  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const close = closeAt(bar.symbol, barMinute)
    const openPx = Number((close * 0.9999).toFixed(4))
    const high = Number((Math.max(openPx, close) * 1.0005).toFixed(4))
    const low = Number((Math.min(openPx, close) * 0.9995).toFixed(4))
    return { ...bar, open: openPx, close, high, low, vwap: close, volume: volumeFor(bar.symbol) }
  })

  const rawQuotes = raw.quotes.map((quote) => {
    const close = closeAt(quote.symbol, origin)
    const half = spreadHalfFor(quote.symbol, close)
    return {
      ...quote,
      bidPrice: Number((close - half).toFixed(2)),
      askPrice: Number((close + half).toFixed(2)),
      bidSize: bidSizeFor(quote.symbol),
      askSize: askSizeFor(quote.symbol),
    }
  })

  const rawTrades = raw.trades.map((trade) => {
    const close = closeAt(trade.symbol, origin)
    return {
      ...trade,
      price: options.tradePriceFor ? options.tradePriceFor(trade.symbol, close) : close,
    }
  })

  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const baseSession = v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, shortAllowed, true)
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))

  const makePricingSnapshot = (symbols: readonly string[], pricingAt: string) => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const endMs = Date.parse(pricingQuery.rangeEndAt)
    const quotes = symbols.map((symbol) => {
      const q = snapshot.latestQuotes[symbol]!
      const eventAt = new Date(endMs).toISOString()
      return { ...q, eventAt, ingestedAt: eventAt }
    })
    const trades = symbols.flatMap((symbol) => {
      const t = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const close = closeAt(symbol, origin)
      const px = options.tradePriceFor ? options.tradePriceFor(symbol, close) : close
      const mk = (offset: number, relativeMs: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...t, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price: px }
      }
      return [mk(1, -2_000), mk(2, 100)]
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
      xenonHistory: baseSession.xenonHistory,
      equityShortEligibility: baseSession.equityShortEligibility,
      ...(options.xenonFilledSymbols === undefined || options.xenonFilledSymbols.length === 0
        ? {}
        : { xenonFilledSymbols: [...options.xenonFilledSymbols] }),
      ...(options.xenonFilledWaterfillQuantities === undefined ||
      Object.keys(options.xenonFilledWaterfillQuantities).length === 0
        ? {}
        : { xenonFilledWaterfillQuantities: { ...options.xenonFilledWaterfillQuantities } }),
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
    protectionGroups: normalizedHeld?.protectionGroups,
  }
}

const sharesOf = (funded: FundedXenonEntry): bigint => BigInt(funded.exitPlan.maximumQuantityAtoms) / quantityScale
const entryOf = (funded: FundedXenonEntry): bigint =>
  BigInt(
    'minimumEntryPriceMicros' in funded.exitPlan.levels
      ? funded.exitPlan.levels.minimumEntryPriceMicros
      : funded.exitPlan.levels.maximumEntryPriceMicros,
  )

const executeP2Sequential = async (
  baseOpts: WaterfillFixtureOptions,
  flags: BaynFeatureFlags = OBSERVED_TRIPLE_RISK_FLAGS,
  maxLegs = 3,
  hooks?: {
    readonly responseFor?: (symbol: string, req: V59XenonJevRequest) => unknown
    readonly partialFillSharesForLeg?: (legIndex: number, symbol: string, orderShares: bigint) => bigint | undefined
  },
) => {
  const held: HeldPositionSpec[] = [...(baseOpts.held ?? [])]
  const filledSymbols: string[] = [...(baseOpts.xenonFilledSymbols ?? [])]
  const waterfillQuantities: Record<string, string> = { ...baseOpts.xenonFilledWaterfillQuantities }
  let equityMicros = BigInt(baseOpts.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS)
  let bpMicros = BigInt(baseOpts.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS)
  let cashMicros = BigInt(baseOpts.cashMicros ?? baseOpts.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS)
  const executed: {
    readonly symbol: string
    readonly side: 'LONG' | 'SHORT'
    readonly shares: bigint
    readonly entryPriceMicros: bigint
    readonly notionalMicros: bigint
    readonly entryFeeMicros: bigint
    readonly stopLossMicros: bigint
    readonly bpUsedMicros: bigint
    readonly target: ReturnType<typeof decideJevEntry> extends Result.Result<infer T, unknown> ? T : never
    readonly doc: Awaited<ReturnType<typeof buildAndDecodeExecutionDoc>>
  }[] = []

  const anchorEquityMicros = baseOpts.highWaterEquityMicros ?? baseOpts.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  for (let i = 0; i < maxLegs; i++) {
    const fix = makeWaterfillFixture({
      ...baseOpts,
      equityMicros: equityMicros.toString(),
      cashMicros: cashMicros.toString(),
      buyingPowerMicros: bpMicros.toString(),
      highWaterEquityMicros: anchorEquityMicros,
      held,
      xenonFilledSymbols: filledSymbols,
      ...(Object.keys(waterfillQuantities).length === 0 ? {} : { xenonFilledWaterfillQuantities: waterfillQuantities }),
    })
    const batch = await buildBatchResultForFixture(fix, flags, {
      responseFor: (sym, req) =>
        hooks?.responseFor ? hooks.responseFor(sym, req) : makeV59Response(req, HIGH_QUALITY),
    })
    if (batch.calledSymbols.length === 0) break
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: flags }))
    if (target.selectedSymbols.length === 0) break
    const sym = target.selectedSymbols[0]!
    const plan = target.exitPolicy.plans[sym]!
    const pricing = fix.makePricingSnapshot([sym], new Date(Date.parse(batch.decidedAt) + 10).toISOString())
    const compiled = Result.getOrThrow(compileJevEntry(target, fix.snapshot, pricing, { featureFlags: flags }))
    const doc = await buildAndDecodeExecutionDoc(fix, compiled, anchorEquityMicros, anchorEquityMicros)
    expect(doc.dispatchable).toBe(true)
    expect(doc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)

    const orderShares = BigInt(doc.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale
    const shares = hooks?.partialFillSharesForLeg?.(i, sym, orderShares) ?? orderShares
    const side: 'LONG' | 'SHORT' = 'minimumEntryPriceMicros' in plan.levels ? 'SHORT' : 'LONG'
    const entryPriceMicros = BigInt(
      'minimumEntryPriceMicros' in plan.levels
        ? plan.levels.minimumEntryPriceMicros
        : plan.levels.maximumEntryPriceMicros,
    )
    const econ = Result.getOrThrow(
      conservativeXenonEntryEconomics({
        protocol: fix.protocol,
        symbol: sym,
        side,
        feeAt: fix.snapshot.manifest.rangeEndAt,
        entryPriceMicros,
        exposurePriceMicros: entryPriceMicros,
        stopLimitPriceMicros: BigInt(plan.levels.stopLimitPriceMicros),
        shares,
      }),
    )
    executed.push({
      symbol: sym,
      side,
      shares,
      entryPriceMicros,
      notionalMicros: shares * entryPriceMicros,
      entryFeeMicros: econ.entryFeeMicros,
      stopLossMicros: econ.conservativeStopLossMicros,
      bpUsedMicros: econ.requiredBuyingPowerMicros,
      target,
      doc,
    })
    held.push({
      symbol: sym,
      quantityAtoms: ((side === 'SHORT' ? -shares : shares) * quantityScale).toString(),
      marketPriceMicros: entryPriceMicros.toString(),
      averageEntryPriceMicros: entryPriceMicros.toString(),
      stopPriceMicros: plan.levels.stopPriceMicros,
      stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
      profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
    })
    filledSymbols.push(sym)
    if (flags.xenonTripleRisk && flags.xenonObservedRanking) {
      waterfillQuantities[sym] = (orderShares * quantityScale).toString()
    }
    equityMicros -= econ.entryFeeMicros
    bpMicros -= econ.requiredBuyingPowerMicros
    cashMicros += (side === 'SHORT' ? econ.notionalMicros : -econ.notionalMicros) - econ.entryFeeMicros
  }
  return executed
}

describe('V60 P2 water-filling allocation and exposure-aligned short weights', () => {
  test('preserves sealed policy hashes and V59 / V60-1x capacity fields', () => {
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(Result.getOrThrow(portfolioRiskPolicyHash(v60PortfolioRiskPolicy))).toBe(
      '8e76ec33f9bbaae10073c14d85d3b1694c6b5d7c126292da664d0990e63458dd',
    )
    const fix = makeWaterfillFixture({ minute: 180, shortAllowed: false })
    const cap1x = entryCapacity(fix.owned.verified, { featureFlags: defaultBaynFeatureFlags })!
    const cap3x = entryCapacity(fix.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })!
    expect(cap1x.isTripleRisk).toBe(false)
    expect(cap1x.sessionRiskBudgetMicros).toBe(cap1x.remainingOpenRiskMicros)
    expect(cap3x.isTripleRisk).toBe(true)
    expect(cap3x.sessionRiskBudgetMicros).toBe((BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 400n) / 10_000n)
    expect(cap3x.remainingSessionRiskMicros).toBe(cap3x.sessionRiskBudgetMicros)

    const v59Fix = makeWaterfillFixture({
      minute: 180,
      shortAllowed: false,
      protocolDocument: candidateJevProtocolV59Document,
    })
    const v59Cap = entryCapacity(v59Fix.owned.verified, { featureFlags: TRIPLE_RISK_FLAGS })!
    expect(v59Cap.sessionRiskBudgetMicros).toBe(v59Cap.remainingOpenRiskMicros)
  })

  test('Dec 30 2026 short weight alignment eliminates repricing share drops (IWM 183, INTC 994, MSFT 155)', async () => {
    // Model Dec 30 equity ($92,544.77), 4x BP ($370,179.08), and exact 25% prior-1m IEX volume caps:
    // IWM vol=734 -> 183 sh, INTC vol=3976 -> 994 sh, MSFT vol=621 -> 155 sh.
    // Bid sits above discounted entry limit so old entry-based weight dropped whole shares in target-planner.
    const eqMicros = '92544770000'
    const bpMicros = '370179080000'
    const fix = makeWaterfillFixture({
      minute: 180,
      shortAllowed: true,
      equityMicros: eqMicros,
      buyingPowerMicros: bpMicros,
      priceFor: (s) => (s === 'IWM' ? 264.43 : s === 'INTC' ? 57.25 : s === 'MSFT' ? 459.76 : 100),
      retFor: (s) => -(s === 'IWM' ? 60 : s === 'INTC' ? 95 : s === 'MSFT' ? 85 : s === 'QQQ' ? 35 : 10),
      volumeFor: (s) => (s === 'IWM' ? 734 : s === 'INTC' ? 3_976 : s === 'MSFT' ? 621 : 50_000),
      spreadHalfFor: (_s, close) => Number(Math.max(0.01, close * 0.0002).toFixed(2)),
    })

    const cap = entryCapacity(fix.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })!
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fix.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const expectedShares: Record<string, bigint> = { IWM: 183n, INTC: 994n, MSFT: 155n }
    for (const [sym, wantShares] of Object.entries(expectedShares)) {
      const ctx = plan.featureContexts.find((c) => c.order.symbol === sym)
      if (ctx === undefined) continue
      const funded = Result.getOrThrow(
        fundXenonEntry(fix.owned.verified, ctx.order, cap.availableSharesFor, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: ctx.signalMinute,
          originatingMinute: ctx.originatingMinute,
          originatingBarCloseMicros: ctx.originatingBarCloseMicros,
          featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: cap.remainingSessionRiskMicros,
          buyingPowerMicros: cap.buyingPowerMicros,
        }),
      )!
      expect(sharesOf(funded)).toBe(wantShares)
      // Verify target weight corresponds to exposureNotionalMicros (bid), not discounted entry limit.
      const bidMicros = usdToMicros(fix.snapshot.latestQuotes[sym]!.bidPrice)
      const entryMicros = entryOf(funded)
      const weightImpliedShares = BigInt(Math.floor((Number(eqMicros) * Math.abs(funded.weight)) / Number(bidMicros)))
      expect(weightImpliedShares).toBeGreaterThanOrEqual(wantShares)
      expect(bidMicros).toBeGreaterThanOrEqual(entryMicros)
    }

    // Sequential execution must fund all 3 legs at exact volume caps (no dropped share, no heldCapPpb shrinkage).
    const executed = await executeP2Sequential({
      minute: 180,
      shortAllowed: true,
      equityMicros: eqMicros,
      buyingPowerMicros: bpMicros,
      priceFor: (s) => (s === 'IWM' ? 264.43 : s === 'INTC' ? 57.25 : s === 'MSFT' ? 459.76 : 100),
      retFor: (s) => -(s === 'IWM' ? 60 : s === 'INTC' ? 95 : s === 'MSFT' ? 85 : s === 'QQQ' ? 35 : 10),
      volumeFor: (s) => (s === 'IWM' ? 734 : s === 'INTC' ? 3_976 : s === 'MSFT' ? 621 : 50_000),
      spreadHalfFor: (_s, close) => Number(Math.max(0.01, close * 0.0002).toFixed(2)),
    })
    expect(executed).toHaveLength(3)
    const bySymbol = new Map(executed.map((l) => [l.symbol, l]))
    expect(bySymbol.get('IWM')?.shares).toBe(183n)
    expect(bySymbol.get('INTC')?.shares).toBe(994n)
    expect(bySymbol.get('MSFT')?.shares).toBe(155n)
    const totalRisk = executed.reduce((sum, l) => sum + l.stopLossMicros, 0n)
    expect(totalRisk).toBeLessThanOrEqual(cap.sessionRiskBudgetMicros)

    // Cold JSON replay must verify cleanly for every leg.
    for (const leg of executed) {
      const roundTripped = Result.getOrThrow(
        Schema.decodeUnknownResult(JevEntryTargetSchema)(JSON.parse(JSON.stringify(leg.target))),
      )
      expect(Result.getOrThrow(canonicalHashV1Result(roundTripped))).toBe(
        Result.getOrThrow(canonicalHashV1Result(leg.target)),
      )
      expect(Result.isSuccess(decodeExecutionDecisionDocument(JSON.parse(JSON.stringify(leg.doc))))).toBe(true)
    }
  }, 20_000)

  test('liquidity-capped full P2 SHORT fill does NOT trigger v60HeldP2ScaleCapPpb shrinkage while genuine partial fill DOES', () => {
    const eqMicros = '92544770000'
    const bpMicros = '370179080000'
    const fix = makeWaterfillFixture({
      minute: 180,
      shortAllowed: true,
      equityMicros: eqMicros,
      buyingPowerMicros: bpMicros,
      priceFor: (s) => (s === 'INTC' ? 57.25 : 100),
      retFor: (s) => -(s === 'INTC' ? 95 : s === 'MSFT' ? 80 : s === 'QQQ' ? 35 : 10),
      volumeFor: (s) => (s === 'INTC' ? 3_976 : 50_000),
    })
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fix.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const intcOrder = plan.fullOriginatingOrders.find(
      (o): o is XenonPlannedEnterOrder => o.action === 'ENTER' && o.symbol === 'INTC',
    )!
    const cap = entryCapacity(fix.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })!

    // 1. Liquidity-capped full fill (993 shares vs 994 cap from vol=3,976) -> heldCapPpb === 1.0!
    const fullCappedPositions = [
      {
        schemaVersion: 'bayn.position.v2' as const,
        accountId: fix.portfolio.brokerState.account.accountId,
        symbol: 'INTC',
        quantityAtoms: (-993n * quantityScale).toString(),
        averageEntryPriceMicros: intcOrder.bracketMicros.entryLimitPriceMicros.toString(),
        costBasisMicros: (-993n * intcOrder.bracketMicros.entryLimitPriceMicros).toString(),
        marketPriceMicros: intcOrder.bracketMicros.entryLimitPriceMicros.toString(),
        marketValueMicros: (-993n * intcOrder.bracketMicros.entryLimitPriceMicros).toString(),
        unrealizedPnlMicros: '0',
        observedAt: fix.observedAt,
      },
    ]
    const cappedResult = Result.getOrThrow(
      v60HeldP2ScaleCapPpb({
        protocol: fix.protocol,
        feeAt: fix.snapshot.manifest.rangeEndAt,
        equityMicros: cap.equityMicros,
        maxSymbolExposureMicros: cap.maxSymbolExposureMicros!,
        perOrderRiskBudgetMicros: cap.perOrderRiskBudgetMicros,
        positions: fullCappedPositions,
        heldOrders: [intcOrder],
        useExecutableRiskCap: true,
        snapshot: fix.snapshot,
        windowMinutes: { originatingMinute: 180, signalMinute: 180 },
      }),
    )
    expect(cappedResult).toBe(1_000_000_000n)

    // 2. Genuine 50% partial fill (500 shares vs 994 cap) -> heldCapPpb < 1.0!
    const partialPositions = [
      {
        ...fullCappedPositions[0]!,
        quantityAtoms: (-500n * quantityScale).toString(),
        costBasisMicros: (-500n * intcOrder.bracketMicros.entryLimitPriceMicros).toString(),
        marketValueMicros: (-500n * intcOrder.bracketMicros.entryLimitPriceMicros).toString(),
      },
    ]
    const partialResult = Result.getOrThrow(
      v60HeldP2ScaleCapPpb({
        protocol: fix.protocol,
        feeAt: fix.snapshot.manifest.rangeEndAt,
        equityMicros: cap.equityMicros,
        maxSymbolExposureMicros: cap.maxSymbolExposureMicros!,
        perOrderRiskBudgetMicros: cap.perOrderRiskBudgetMicros,
        positions: partialPositions,
        heldOrders: [intcOrder],
        useExecutableRiskCap: true,
        snapshot: fix.snapshot,
        windowMinutes: { originatingMinute: 180, signalMinute: 180 },
      }),
    )
    expect(partialResult).toBeLessThan(600_000_000n)
  })

  test('water-filling redistributes liquidity surplus to uncapped Core2 & unstarved ETF within 400bp session risk', async () => {
    // Core1 (AMD) is tightly liquidity-capped (vol=400 -> 100 sh @ $100 = $10k).
    // Core2 (MSFT) and ETF (QQQ) are liquid (vol=50,000).
    // Under old phantom reservation, ETF was starved to ~$50.5k and greedy risk dropped leg 3.
    // Under water-filling, all 3 legs fill, ETF expands beyond $55k, and total risk <= 400bp.
    const executed = await executeP2Sequential({
      minute: 180,
      shortAllowed: true,
      priceFor: () => 100,
      retFor: (s) => -(s === 'AMD' ? 120 : s === 'MSFT' ? 95 : s === 'QQQ' ? 40 : 10),
      volumeFor: (s) => (s === 'AMD' ? 400 : 50_000),
    })
    expect(executed).toHaveLength(3)
    const bySymbol = new Map(executed.map((l) => [l.symbol, l]))
    const amd = bySymbol.get('AMD')!
    const etf = bySymbol.get('QQQ')!
    const core2 = bySymbol.get('MSFT')!
    // Independently compute exact #17953 remaining session headroom for leg 3 (AMD) after prior entry fees & held stops.
    const priorEntryFees = executed.slice(0, 2).reduce((sum, l) => sum + l.entryFeeMicros, 0n)
    const priorHeldRisk = executed.slice(0, 2).reduce((sum, l) => sum + (l.stopLossMicros - l.entryFeeMicros), 0n)
    const amdEquityMicros = BigInt(PAPER_ACCOUNT_EQUITY_MICROS) - priorEntryFees
    const amdSessionEval = Result.getOrThrow(
      evaluateSessionDrawdownState({
        equityMicros: amdEquityMicros.toString(),
        recorded: {
          highWaterEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
          maxDrawdownBpsFloor: 0,
          priorDenial: false,
        },
        hardHaltDrawdownBps: v60PortfolioRiskPolicy.hardHaltDrawdownBps,
        symbol: 'ACCOUNT',
      }),
    )
    const amdHeadroomMicros = amdSessionEval.remainingHeadroomMicros - priorHeldRisk
    const amdPlan = amd.target.exitPolicy.plans['AMD']!
    const amdFix = makeWaterfillFixture({ minute: 180, shortAllowed: true })
    const amdFeeAt = amdFix.snapshot.manifest.rangeEndAt
    const amdLiquidityCap = 100n
    const amdFit = Result.getOrThrow(
      maxExecutableV60Shares({
        protocol: amdFix.protocol,
        symbol: 'AMD',
        side: 'SHORT',
        feeAt: amdFeeAt,
        entryPriceMicros: amd.entryPriceMicros,
        exposurePriceMicros: amd.entryPriceMicros,
        stopLimitPriceMicros: BigInt(amdPlan.levels.stopLimitPriceMicros),
        upperShares: amdLiquidityCap,
        maxSymbolExposureMicros: 111_606_000_000n,
        riskBudgetMicros: amdHeadroomMicros,
      }),
    )
    const expectedAmdShares = amdFit.shares < amdLiquidityCap ? amdFit.shares : amdLiquidityCap
    expect(amd.shares).toBe(expectedAmdShares)
    if (amd.shares < amdLiquidityCap) {
      const plusOneEcon = Result.getOrThrow(
        conservativeXenonEntryEconomics({
          protocol: amdFix.protocol,
          symbol: 'AMD',
          side: 'SHORT',
          feeAt: amdFeeAt,
          entryPriceMicros: amd.entryPriceMicros,
          exposurePriceMicros: amd.entryPriceMicros,
          stopLimitPriceMicros: BigInt(amdPlan.levels.stopLimitPriceMicros),
          shares: amd.shares + 1n,
        }),
      )
      expect(plusOneEcon.conservativeStopLossMicros).toBeGreaterThan(amdHeadroomMicros)
    }
    expect(etf.notionalMicros).toBeGreaterThan(55_000_000_000n)
    expect(core2.notionalMicros).toBeGreaterThan(70_000_000_000n)
    const totalRisk = executed.reduce((sum, l) => sum + l.stopLossMicros, 0n)
    const totalEntryFees = executed.reduce((sum, l) => sum + l.entryFeeMicros, 0n)
    const totalRemainingRisk = executed.reduce((sum, l) => sum + (l.stopLossMicros - l.entryFeeMicros), 0n)
    const sessionRiskCap = (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 400n) / 10_000n
    // Remaining mark-to-stop-limit + exit-fee risk fits inside 400bp (matching heldStopRisk / #17953).
    expect(totalRemainingRisk).toBeLessThanOrEqual(sessionRiskCap)
    expect(totalRisk).toBeLessThanOrEqual(sessionRiskCap + totalEntryFees)
    expect(totalRemainingRisk).toBeGreaterThan((sessionRiskCap * 92n) / 100n)
  }, 20_000)

  test('submits highest expected-net-dollar leg first among admitted P2 legs', async () => {
    const fix = makeWaterfillFixture({
      minute: 180,
      shortAllowed: true,
      priceFor: () => 100,
      retFor: (s) => -(s === 'AMD' ? 150 : s === 'MSFT' ? 60 : s === 'QQQ' ? 35 : 10),
      volumeFor: (s) => (s === 'AMD' ? 200 : 50_000), // AMD capped to 50 sh ($5k) -> low expected $ despite high bps!
    })
    const batch = await buildBatchResultForFixture(fix, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (_sym, req) => makeV59Response(req, HIGH_QUALITY),
    })
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
    expect(target.selectedSymbols).toHaveLength(1)
    // AMD is capped at $5k (~$75 expected net), far less than MSFT (~$100k * 60bp = ~$600 expected net).
    expect(target.selectedSymbols[0]).toBe('MSFT')
  })

  test('property: allocateV60P2WaterfillShares obeys all caps, leaves zero stranded shares, and beats uniform scaling under liquidity caps', () => {
    const fix = makeWaterfillFixture({ minute: 180, shortAllowed: true })
    const feeAt = fix.snapshot.manifest.rangeEndAt
    const eq = 93_000_000_000n
    const riskCap = (eq * 400n) / 10_000n // 400bp = $3,720
    const perOrderRisk = (eq * 210n) / 10_000n // 210bp = $1,953
    const maxSymExp = 111_606_000_000n
    const exposureCap = (eq * 288n) / 100n
    const minBuy = BigInt(fix.protocol.executionModel.precision.minimumBuyNotionalMicros)

    // Deterministic LCG PRNG across 40 randomized 1-3 leg P2 baskets.
    let seed = 0x1230_2026n
    const next = (mod: bigint): bigint => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n)
      return (seed >> 16n) % mod
    }

    let beatUniformCount = 0
    for (let trial = 0; trial < 40; trial++) {
      const side: 'LONG' | 'SHORT' = trial % 2 === 0 ? 'SHORT' : 'LONG'
      const legCount = Number(1n + next(3n))
      const syms = ['NVDA', 'MSFT', 'QQQ'].slice(0, legCount)
      const bpCap = trial % 4 === 0 ? (eq * 22n) / 10n : eq * 4n // Stress tight 2.2x BP on 25% of trials!

      const legs = syms.map((symbol, idx) => {
        const pxUsd = 50n + next(450n)
        const entryPriceMicros = pxUsd * 1_000_000n
        const spreadOffset = side === 'SHORT' ? next(20_000n) : 0n
        const exposurePriceMicros = entryPriceMicros + spreadOffset
        const stopBps = idx === 2 ? 100n : 150n
        const stopLimitPriceMicros =
          side === 'SHORT'
            ? (entryPriceMicros * (10_000n + stopBps + 20n)) / 10_000n
            : (entryPriceMicros * (10_000n - stopBps - 20n)) / 10_000n
        const liqCap = idx === 0 && trial % 3 === 0 ? 10n + next(80n) : 200n + next(1_500n)
        const fit = Result.getOrThrow(
          maxExecutableV60Shares({
            protocol: fix.protocol,
            symbol,
            side,
            feeAt,
            entryPriceMicros,
            exposurePriceMicros,
            stopLimitPriceMicros,
            upperShares: liqCap,
            maxSymbolExposureMicros: maxSymExp,
            riskBudgetMicros: perOrderRisk,
            buyingPowerMicros: bpCap,
            minimumBuyNotionalMicros: minBuy,
          }),
        )
        const w = computeV60P2LegAllocationWeight({
          alignedReturnBpsMicros: (15n + next(140n)) * V60_P2_BPS_MICROS,
          spreadBpsMicros: (1n + next(15n)) * V60_P2_BPS_MICROS,
          roundTripFeeBpsMicros: V60_P2_BPS_MICROS,
          stopDistanceBps: stopBps,
          compositeQualityMicros: 550_000n + next(450_000n),
        })
        return {
          symbol,
          entryPriceMicros,
          exposurePriceMicros,
          stopLimitPriceMicros,
          maxShares: fit.shares,
          standaloneEcon: fit.econ!,
          maxSymbolExposureMicros: maxSymExp,
          perOrderRiskBudgetMicros: perOrderRisk,
          minimumBuyNotionalMicros: minBuy,
          weightMicros: w.weightMicros,
          costAdjustedEdgeBpsMicros: w.costAdjustedEdgeBpsMicros,
          qualityFactorMicros: w.qualityFactorMicros,
        }
      })
      if (legs.some((l) => l.maxShares <= 0n || l.standaloneEcon === undefined)) continue

      const allocated = Result.getOrThrow(
        allocateV60P2WaterfillShares({
          protocol: fix.protocol,
          feeAt,
          side,
          legs,
          riskBudgetMicros: riskCap,
          buyingPowerMicros: bpCap,
          exposureBudgetMicros: exposureCap,
        }),
      )
      if (allocated === null) continue

      let sumRisk = 0n
      let sumExp = 0n
      let sumBp = 0n
      for (const leg of legs) {
        const res = allocated.get(leg.symbol)!
        expect(res.shares).toBeGreaterThan(0n)
        expect(res.shares).toBeLessThanOrEqual(leg.maxShares)
        expect(res.econ.conservativeStopLossMicros).toBeLessThanOrEqual(perOrderRisk)
        expect(res.econ.exposureNotionalMicros).toBeLessThanOrEqual(maxSymExp)
        sumRisk += res.econ.conservativeStopLossMicros
        sumExp += res.econ.exposureNotionalMicros
        sumBp += res.econ.requiredBuyingPowerMicros
      }
      expect(sumRisk).toBeLessThanOrEqual(riskCap)
      expect(sumExp).toBeLessThanOrEqual(exposureCap)
      expect(sumBp).toBeLessThanOrEqual(bpCap)

      // Zero stranded shares check: no unsaturated leg may add +1 share without violating a joint cap.
      for (const leg of legs) {
        const res = allocated.get(leg.symbol)!
        if (res.shares >= leg.maxShares) continue
        const plusOne = Result.getOrThrow(
          conservativeXenonEntryEconomics({
            protocol: fix.protocol,
            symbol: leg.symbol,
            side,
            feeAt,
            entryPriceMicros: leg.entryPriceMicros,
            exposurePriceMicros: leg.exposurePriceMicros,
            stopLimitPriceMicros: leg.stopLimitPriceMicros,
            shares: res.shares + 1n,
          }),
        )
        const dRisk = plusOne.conservativeStopLossMicros - res.econ.conservativeStopLossMicros
        const dExp = plusOne.exposureNotionalMicros - res.econ.exposureNotionalMicros
        const dBp = plusOne.requiredBuyingPowerMicros - res.econ.requiredBuyingPowerMicros
        expect(
          sumRisk + dRisk > riskCap ||
            sumExp + dExp > exposureCap ||
            sumBp + dBp > bpCap ||
            plusOne.conservativeStopLossMicros > perOrderRisk ||
            plusOne.exposureNotionalMicros > maxSymExp,
        ).toBe(true)
      }

      // Compare total deployed risk against naive uniform proportional scaling.
      const totalRawRisk = legs.reduce((s, l) => s + l.standaloneEcon.conservativeStopLossMicros, 0n)
      if (totalRawRisk > riskCap && legs.length >= 2) {
        const uniScalePpb = (riskCap * 1_000_000_000n) / totalRawRisk
        const uniRisk = legs.reduce((s, l) => {
          const sh = (l.maxShares * uniScalePpb) / 1_000_000_000n
          if (sh <= 0n) return s
          return (
            s +
            Result.getOrThrow(
              conservativeXenonEntryEconomics({
                protocol: fix.protocol,
                symbol: l.symbol,
                side,
                feeAt,
                entryPriceMicros: l.entryPriceMicros,
                exposurePriceMicros: l.exposurePriceMicros,
                stopLimitPriceMicros: l.stopLimitPriceMicros,
                shares: sh,
              }),
            ).conservativeStopLossMicros
          )
        }, 0n)
        if (sumRisk > uniRisk) beatUniformCount++
      }

      // Verify signed causal cost-adjusted score matches the sign of costAdjustedEdgeBpsMicros.
      const first = allocated.get(legs[0]!.symbol)!
      const firstScore = causalV60P2CostAdjustedScoreMicros({
        allocatedNotionalMicros: first.econ.notionalMicros,
        costAdjustedEdgeBpsMicros: legs[0]!.costAdjustedEdgeBpsMicros,
        qualityFactorMicros: legs[0]!.qualityFactorMicros,
      })
      expect(firstScore).not.toBeNull()
      if (legs[0]!.costAdjustedEdgeBpsMicros! > 0n) {
        expect(firstScore!).toBeGreaterThanOrEqual(0n)
      } else if (legs[0]!.costAdjustedEdgeBpsMicros! < 0n) {
        expect(firstScore!).toBeLessThanOrEqual(0n)
      } else {
        expect(firstScore!).toBe(0n)
      }
    }
    expect(beatUniformCount).toBeGreaterThan(0)
  })

  test('fails closed when remainingSessionRiskMicros === 0n while remainingOpenRiskMicros > 0n', async () => {
    const fix = makeWaterfillFixture({
      minute: 181,
      shortAllowed: false,
      xenonFilledSymbols: ['AVGO'],
      held: [
        {
          symbol: 'AVGO',
          quantityAtoms: (500n * quantityScale).toString(),
          marketPriceMicros: '100000000',
          stopPriceMicros: '90200000',
          stopLimitPriceMicros: '90000000',
          profitLimitPriceMicros: '120000000',
        },
      ],
      priceFor: () => 100,
      retFor: (s) => (s === 'AVGO' ? 130 : s === 'MSFT' ? 95 : s === 'QQQ' ? 35 : 10),
    })
    const cap = entryCapacity(fix.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })!
    expect(cap.remainingSessionRiskMicros).toBe(0n)
    expect(cap.remainingOpenRiskMicros).toBeGreaterThan(0n)

    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fix.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const batch = await buildBatchResultForFixture(fix, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (_sym, req) => makeV59Response(req, HIGH_QUALITY),
    })
    expect(batch.calledSymbols).toEqual([])
    const basket = Result.getOrThrow(
      selectFundedXenonBasket(
        fix.owned.verified,
        cap,
        plan,
        (sym) => {
          const req = batch.requestsBySymbol.get(sym)
          return req === undefined ? undefined : { request: req, rawResponse: batch.responsesBySymbol.get(sym) }
        },
        { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS },
      ),
    )
    expect(basket.selected).toEqual([])

    // Direct screening check on canFundV60ObservedOrder also rejects immediately.
    const flatFix = makeWaterfillFixture({ minute: 181, shortAllowed: false, priceFor: () => 100, retFor: () => 95 })
    const flatPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(flatFix.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const candidateCtx = flatPlan.featureContexts[0]!
    const lastBar = flatFix.snapshot.bars.findLast(
      (b) =>
        b.symbol === candidateCtx.order.symbol &&
        b.final &&
        Date.parse(b.eventAt) === Date.parse(flatFix.snapshot.manifest.rangeEndAt) - 60_000,
    )!
    const priced = Result.getOrThrow(
      priceXenonEntry({
        symbol: candidateCtx.order.symbol,
        side: candidateCtx.order.side,
        protocol: flatFix.protocol,
        snapshot: flatFix.snapshot,
        lastBar,
        originatingBarCloseMicros: candidateCtx.originatingBarCloseMicros,
        minute: candidateCtx.signalMinute,
        originatingMinute: candidateCtx.originatingMinute,
        stopBps: candidateCtx.order.bracketMicros.stopDistanceBps,
      }),
    )!
    expect(
      Result.getOrThrow(
        canFundV60ObservedOrder({
          observation: flatFix.owned.verified,
          order: candidateCtx.order,
          priced,
          capacity: { ...cap, heldSymbols: new Set() },
          stage: 'verified',
          featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        }),
      ),
    ).toBe(false)
  })

  test('grace-window thinner bar cannot disguise a partial fill on an originating thicker bar as full', () => {
    const fix = makeWaterfillFixture({
      minute: 181,
      shortAllowed: true,
      priceFor: (s) => (s === 'INTC' ? 57.25 : 100),
      retFor: (s) => -(s === 'INTC' ? 95 : s === 'MSFT' ? 80 : s === 'QQQ' ? 35 : 10),
      volumeFor: () => 50_000,
    })
    const openMs = fix.openMs
    const patchedSnapshot = {
      ...fix.snapshot,
      bars: fix.snapshot.bars.map((b) => {
        if (b.symbol !== 'INTC') return b
        const m = Math.round((Date.parse(b.eventAt) - openMs) / 60_000)
        if (m === 180) return { ...b, volume: 4_000 } // cap = 1,000 shares on originating bar
        if (m === 181) return { ...b, volume: 2_000 } // cap = 500 shares on later grace bar
        return b
      }),
    }
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fix.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const intcOrder = plan.fullOriginatingOrders.find(
      (o): o is XenonPlannedEnterOrder => o.action === 'ENTER' && o.symbol === 'INTC',
    )!
    const cap = entryCapacity(fix.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })!
    const positions = [
      {
        schemaVersion: 'bayn.position.v2' as const,
        accountId: fix.portfolio.brokerState.account.accountId,
        symbol: 'INTC',
        quantityAtoms: (-500n * quantityScale).toString(),
        averageEntryPriceMicros: intcOrder.bracketMicros.entryLimitPriceMicros.toString(),
        costBasisMicros: (-500n * intcOrder.bracketMicros.entryLimitPriceMicros).toString(),
        marketPriceMicros: intcOrder.bracketMicros.entryLimitPriceMicros.toString(),
        marketValueMicros: (-500n * intcOrder.bracketMicros.entryLimitPriceMicros).toString(),
        unrealizedPnlMicros: '0',
        observedAt: fix.observedAt,
      },
    ]
    const scaleCap = Result.getOrThrow(
      v60HeldP2ScaleCapPpb({
        protocol: fix.protocol,
        feeAt: patchedSnapshot.manifest.rangeEndAt,
        equityMicros: cap.equityMicros,
        maxSymbolExposureMicros: cap.maxSymbolExposureMicros!,
        perOrderRiskBudgetMicros: cap.perOrderRiskBudgetMicros,
        positions,
        heldOrders: [intcOrder],
        useExecutableRiskCap: true,
        snapshot: patchedSnapshot,
        windowMinutes: { originatingMinute: 180, signalMinute: 181 },
      }),
    )
    expect(scaleCap).toBeLessThan(600_000_000n)
  })

  test('allocateV60P2WaterfillShares reserves viable minimum whole shares before splitting tight BP', () => {
    const fix = makeWaterfillFixture({ minute: 180, shortAllowed: false })
    const feeAt = fix.snapshot.manifest.rangeEndAt
    const minBuy = BigInt(fix.protocol.executionModel.precision.minimumBuyNotionalMicros)
    const makeLeg = (symbol: string, pxDollars: bigint, maxShares: bigint) => {
      const entryPriceMicros = pxDollars * 1_000_000n
      const stopLimitPriceMicros = (entryPriceMicros * 983n) / 1_000n
      const fit = Result.getOrThrow(
        maxExecutableV60Shares({
          protocol: fix.protocol,
          symbol,
          side: 'LONG',
          feeAt,
          entryPriceMicros,
          exposurePriceMicros: entryPriceMicros,
          stopLimitPriceMicros,
          upperShares: maxShares,
          maxSymbolExposureMicros: 100_000_000_000n,
          riskBudgetMicros: 2_000_000_000n,
          minimumBuyNotionalMicros: minBuy,
        }),
      )
      return {
        symbol,
        entryPriceMicros,
        exposurePriceMicros: entryPriceMicros,
        stopLimitPriceMicros,
        maxShares: fit.shares,
        standaloneEcon: fit.econ!,
        maxSymbolExposureMicros: 100_000_000_000n,
        perOrderRiskBudgetMicros: 2_000_000_000n,
        minimumBuyNotionalMicros: minBuy,
        weightMicros: 10_000n,
      }
    }
    const legs = [makeLeg('MSFT', 500n, 1n), makeLeg('INTC', 100n, 6n)]
    const allocated = Result.getOrThrow(
      allocateV60P2WaterfillShares({
        protocol: fix.protocol,
        feeAt,
        side: 'LONG',
        legs,
        riskBudgetMicros: 4_000_000_000n,
        buyingPowerMicros: 650_000_000n,
        exposureBudgetMicros: 10_000_000_000n,
      }),
    )
    expect(allocated).not.toBeNull()
    expect(allocated!.get('MSFT')?.shares).toBe(1n)
    expect(allocated!.get('INTC')?.shares).toBe(1n)
  })

  test('phase-2 residual sweep expands previously risk-limited peer using released risk headroom', () => {
    const fix = makeWaterfillFixture({ minute: 180, shortAllowed: false })
    const feeAt = fix.snapshot.manifest.rangeEndAt
    const minBuy = BigInt(fix.protocol.executionModel.precision.minimumBuyNotionalMicros)
    const makeLeg = (symbol: string, pxDollars: bigint, stopLimitMicros: bigint, maxShares: bigint) => {
      const entryPriceMicros = pxDollars * 1_000_000n
      const fit = Result.getOrThrow(
        maxExecutableV60Shares({
          protocol: fix.protocol,
          symbol,
          side: 'LONG',
          feeAt,
          entryPriceMicros,
          exposurePriceMicros: entryPriceMicros,
          stopLimitPriceMicros: stopLimitMicros,
          upperShares: maxShares,
          maxSymbolExposureMicros: 100_000_000_000n,
          riskBudgetMicros: 2_000_000_000n,
          minimumBuyNotionalMicros: minBuy,
        }),
      )
      return {
        symbol,
        entryPriceMicros,
        exposurePriceMicros: entryPriceMicros,
        stopLimitPriceMicros: stopLimitMicros,
        maxShares: fit.shares,
        standaloneEcon: fit.econ!,
        maxSymbolExposureMicros: 100_000_000_000n,
        perOrderRiskBudgetMicros: 2_000_000_000n,
        minimumBuyNotionalMicros: minBuy,
        weightMicros: 10_000n,
      }
    }
    // $100 leg (~$1.70 risk/sh) and $500 leg (~$6.00 risk/sh), $200 risk budget, $12,050 BP.
    // Phase 1 gives ~$100 risk each (58 sh @ $100 = $5,800, 16 sh @ $500 = $8,000, total $13,800 > $12,050 BP).
    // Phase 2 cuts $500 leg to 12 sh ($6,000), releasing ~$24 of risk so the $100 leg expands past 58 sh!
    const legs = [makeLeg('INTC', 100n, 98_300_000n, 200n), makeLeg('MSFT', 500n, 494_000_000n, 50n)]
    const riskCap = 200_000_000n
    const bpCap = 12_050_000_000n
    const expCap = 100_000_000_000n
    const allocated = Result.getOrThrow(
      allocateV60P2WaterfillShares({
        protocol: fix.protocol,
        feeAt,
        side: 'LONG',
        legs,
        riskBudgetMicros: riskCap,
        buyingPowerMicros: bpCap,
        exposureBudgetMicros: expCap,
      }),
    )
    expect(allocated).not.toBeNull()
    const intc = allocated!.get('INTC')!
    const msft = allocated!.get('MSFT')!
    expect(intc.shares).toBeGreaterThan(58n)
    expect(intc.econ.conservativeStopLossMicros + msft.econ.conservativeStopLossMicros).toBeLessThanOrEqual(riskCap)
    expect(intc.econ.requiredBuyingPowerMicros + msft.econ.requiredBuyingPowerMicros).toBeLessThanOrEqual(bpCap)
  })

  test('water-filled full fill on leg 1 does NOT double-shrink leg 2 or leg 3 below remaining joint budget', async () => {
    // 3 equal LONG legs @ $100, 150bp stop (~$1.70/sh), 400bp session cap ($3,720).
    // Leg 1 fills completely at its water-filled share count (~728 sh, NOT 1,077 standalone).
    // Legs 2 and 3 must NOT be double-shrunk to 728/1077 (~67%) of standalone: together all 3
    // must utilize >95% of the 400bp session risk budget!
    const executed = await executeP2Sequential({
      minute: 180,
      shortAllowed: false,
      priceFor: () => 100,
      retFor: (s) => (s === 'AMD' || s === 'MSFT' ? 95 : s === 'QQQ' ? 40 : 10),
      volumeFor: () => 50_000,
    })
    expect(executed).toHaveLength(3)
    const totalRemainingRisk = executed.reduce((sum, l) => sum + (l.stopLossMicros - l.entryFeeMicros), 0n)
    const sessionRiskCap = (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 400n) / 10_000n
    expect(totalRemainingRisk).toBeLessThanOrEqual(sessionRiskCap)
    expect(totalRemainingRisk).toBeGreaterThan((sessionRiskCap * 95n) / 100n)
  }, 20_000)

  test('coordinates with #17953 entryRiskBudget under intraday drawdown (highWater $95k, equity $93k -> $1,800 cap)', async () => {
    const highWaterMicros = '95000000000'
    const eqMicros = '93000000000'
    // #17953 evaluateSessionDrawdownState rounds remainingHeadroomMicros down by 1 micro ($1,799.999999).
    const expectedHeadroom = 1_799_999_999n

    const fix = makeWaterfillFixture({
      minute: 180,
      shortAllowed: false,
      equityMicros: eqMicros,
      buyingPowerMicros: '372000000000',
      highWaterEquityMicros: highWaterMicros,
      priceFor: () => 100,
      retFor: (s) => (s === 'AMD' || s === 'MSFT' ? 95 : s === 'QQQ' ? 40 : 10),
    })
    const cap = entryCapacity(fix.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })!
    expect(cap.remainingOpenRiskMicros).toBe(expectedHeadroom)
    expect(cap.remainingSessionRiskMicros).toBe(expectedHeadroom)

    const executed = await executeP2Sequential({
      minute: 180,
      shortAllowed: false,
      equityMicros: eqMicros,
      buyingPowerMicros: '372000000000',
      highWaterEquityMicros: highWaterMicros,
      priceFor: () => 100,
      retFor: (s) => (s === 'AMD' || s === 'MSFT' ? 95 : s === 'QQQ' ? 40 : 10),
    })
    expect(executed).toHaveLength(3)
    const totalRemainingRisk = executed.reduce((sum, l) => sum + (l.stopLossMicros - l.entryFeeMicros), 0n)
    expect(totalRemainingRisk).toBeLessThanOrEqual(expectedHeadroom)
    expect(totalRemainingRisk).toBeGreaterThan((expectedHeadroom * 95n) / 100n)
  }, 20_000)

  test('signed causal weight sweep preserves negative/absent semantics and differentiates positive edge', () => {
    const sweep = [-120n, -1n, 0n, 2n, 5n, 10n, 20n, 40n, 60n, 80n, 100n]
    const spreadBpsMicros = 20n * V60_P2_BPS_MICROS
    const feeBpsMicros = 1n * V60_P2_BPS_MICROS
    const stopDistanceBps = 150n
    const qualityMicros = 800_000n
    const notionalMicros = 50_000_000_000n

    const results = sweep.map((retBps) => {
      const w = computeV60P2LegAllocationWeight({
        alignedReturnBpsMicros: retBps * V60_P2_BPS_MICROS,
        spreadBpsMicros,
        roundTripFeeBpsMicros: feeBpsMicros,
        stopDistanceBps,
        compositeQualityMicros: qualityMicros,
      })
      const score = causalV60P2CostAdjustedScoreMicros({
        allocatedNotionalMicros: notionalMicros,
        costAdjustedEdgeBpsMicros: w.costAdjustedEdgeBpsMicros,
        qualityFactorMicros: w.qualityFactorMicros,
      })
      return { retBps, w, score }
    })

    // -120..+40 minus 41bp round-trip cost (2 * 20bp spread + 1bp fee) are strictly negative:
    // minimal weight floor flagged, score strictly negative.
    for (const r of results.slice(0, 8)) {
      expect(r.w.costAdjustedEdgeBpsMicros).toBe((r.retBps - 41n) * V60_P2_BPS_MICROS)
      expect(r.w.costAdjustedEdgeBpsMicros!).toBeLessThan(0n)
      expect(r.w.weightFloorApplied).toBe(true)
      expect(r.w.weightMicros).toBe(V60_P2_MIN_ALLOCATION_WEIGHT_MICROS)
      expect(r.score!).toBeLessThan(0n)
    }

    // +60, +80, +100 yield strictly increasing non-floored weights and positive scores.
    const [r60, r80, r100] = results.slice(8)
    expect(r60!.w.costAdjustedEdgeBpsMicros).toBe(19n * V60_P2_BPS_MICROS)
    expect(r80!.w.costAdjustedEdgeBpsMicros).toBe(39n * V60_P2_BPS_MICROS)
    expect(r100!.w.costAdjustedEdgeBpsMicros).toBe(59n * V60_P2_BPS_MICROS)
    expect(r60!.w.weightMicros).toBe(101_333n)
    expect(r80!.w.weightMicros).toBe(208_000n)
    expect(r100!.w.weightMicros).toBe(314_666n)
    for (const r of [r60!, r80!, r100!]) {
      expect(r.w.weightFloorApplied).toBe(false)
      expect(r.w.weightMicros).toBeLessThan(V60_P2_MAX_ALLOCATION_WEIGHT_MICROS)
      expect(r.score!).toBeGreaterThan(0n)
    }
    expect(r60!.score!).toBeLessThan(r80!.score!)
    expect(r80!.score!).toBeLessThan(r100!.score!)

    // Absent directional return preserves null edge and null score.
    const absent = computeV60P2LegAllocationWeight({
      alignedReturnBpsMicros: undefined,
      spreadBpsMicros,
      roundTripFeeBpsMicros: feeBpsMicros,
      stopDistanceBps,
      compositeQualityMicros: qualityMicros,
    })
    expect(absent.costAdjustedEdgeBpsMicros).toBeNull()
    expect(absent.weightFloorApplied).toBe(true)
    expect(absent.weightMicros).toBe(V60_P2_MIN_ALLOCATION_WEIGHT_MICROS)
    expect(
      causalV60P2CostAdjustedScoreMicros({
        allocatedNotionalMicros: notionalMicros,
        costAdjustedEdgeBpsMicros: absent.costAdjustedEdgeBpsMicros,
        qualityFactorMicros: absent.qualityFactorMicros,
      }),
    ).toBeNull()
  })

  test('Dec 30 2026 P2 inputs discriminate IWM < MSFT < INTC without floor saturation at 0bp and 1bp fees', () => {
    const inputs = [
      { symbol: 'IWM', grossBpsMicros: 35_800_000n, spreadBpsMicros: 756_000n, qualityMicros: 746_972n },
      { symbol: 'MSFT', grossBpsMicros: 56_220_000n, spreadBpsMicros: 8_050_000n, qualityMicros: 793_285n },
      { symbol: 'INTC', grossBpsMicros: 101_900_000n, spreadBpsMicros: 1_750_000n, qualityMicros: 816_180n },
    ] as const

    for (const feeBps of [0n, 1n]) {
      const weights = inputs.map((item) =>
        computeV60P2LegAllocationWeight({
          alignedReturnBpsMicros: item.grossBpsMicros,
          spreadBpsMicros: item.spreadBpsMicros,
          roundTripFeeBpsMicros: feeBps * V60_P2_BPS_MICROS,
          stopDistanceBps: 150n,
          compositeQualityMicros: item.qualityMicros,
        }),
      )
      const [iwm, msft, intc] = weights
      for (const w of weights) {
        expect(w.weightFloorApplied).toBe(false)
        expect(w.weightMicros).toBeGreaterThan(V60_P2_MIN_ALLOCATION_WEIGHT_MICROS)
        expect(w.weightMicros).toBeLessThan(V60_P2_MAX_ALLOCATION_WEIGHT_MICROS)
      }
      expect(iwm!.weightMicros).toBeLessThan(msft!.weightMicros)
      expect(msft!.weightMicros).toBeLessThan(intc!.weightMicros)
      if (feeBps === 0n) {
        expect(iwm!.weightMicros).toBe(170_747n)
        expect(msft!.weightMicros).toBe(212_177n)
        expect(intc!.weightMicros).toBe(535_414n)
      }
    }
  })

  test('conservativeXenonEntryEconomics computes asymmetric round-trip fees without doubling SHORT sell fees', () => {
    const fix = makeWaterfillFixture({ minute: 180, shortAllowed: true })
    // Use 2026-07-15T18:00:00.000Z (within alpaca schedule with positive SEC & TAF sell fees) to catch any sell-fee doubling.
    const feeAt = '2026-07-15T18:00:00.000Z'
    const entryPriceMicros = 100_000_000n
    const shares = 500n
    const longEcon = Result.getOrThrow(
      conservativeXenonEntryEconomics({
        protocol: fix.protocol,
        symbol: 'MSFT',
        side: 'LONG',
        feeAt,
        entryPriceMicros,
        exposurePriceMicros: entryPriceMicros,
        stopLimitPriceMicros: 98_500_000n,
        shares,
      }),
    )
    const shortEcon = Result.getOrThrow(
      conservativeXenonEntryEconomics({
        protocol: fix.protocol,
        symbol: 'MSFT',
        side: 'SHORT',
        feeAt,
        entryPriceMicros,
        exposurePriceMicros: entryPriceMicros,
        stopLimitPriceMicros: 101_500_000n,
        shares,
      }),
    )
    // On SHORT, entry is SELL (SEC/TAF/CAT) and stop cover is BUY (CAT only): round-trip MUST be < 2 * entryFee.
    expect(shortEcon.entryFeeMicros).toBeGreaterThan(longEcon.entryFeeMicros)
    expect(shortEcon.roundTripFeeMicros).toBeGreaterThan(shortEcon.entryFeeMicros)
    expect(shortEcon.roundTripFeeMicros).toBeLessThan(2n * shortEcon.entryFeeMicros)
    // On LONG, entry is BUY (CAT only) and stop exit is SELL (SEC/TAF/CAT): round-trip MUST be > 2 * entryFee.
    expect(longEcon.roundTripFeeMicros).toBeGreaterThan(2n * longEcon.entryFeeMicros)
    // Total round-trip fee matches within rounding tolerance (exit notional differs by ±150bp).
    const diff =
      shortEcon.roundTripFeeMicros >= longEcon.roundTripFeeMicros
        ? shortEcon.roundTripFeeMicros - longEcon.roundTripFeeMicros
        : longEcon.roundTripFeeMicros - shortEcon.roundTripFeeMicros
    expect(diff).toBeLessThanOrEqual(50_000n)
  })

  test('counter-directional rawSignalValue fallback never flips positive via Math.abs', async () => {
    const fix = makeWaterfillFixture({
      minute: 180,
      shortAllowed: true,
      priceFor: () => 100,
      retFor: (s) => -(s === 'AMD' ? 120 : s === 'MSFT' ? 95 : s === 'QQQ' ? 35 : 10),
    })
    const batch = await buildBatchResultForFixture(fix, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (_sym, req) => makeV59Response(req, HIGH_QUALITY),
    })
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fix.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const cap = entryCapacity(fix.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })!
    // Remove only the 30-minute lookback bar (originatingMinute - 30) so short liquidity checks still pass
    // while causalAlignedReturnBpsMicros takes the rawSignalValue fallback branch.
    // Set AMD's rawSignalValue positive (+200bp) — counter-directional for a SHORT!
    const origin = originatingXenonDecisionMinute(180, 2, fix.protocol) ?? 180
    const prevMs = Date.parse(fix.snapshot.manifest.rangeStartAt) + (origin - 30) * 60_000
    const counterPlan = {
      ...plan,
      featureContexts: plan.featureContexts.map((ctx) =>
        ctx.order.symbol === 'AMD'
          ? { ...ctx, rawSignalValue: 200 }
          : ctx.order.symbol === 'MSFT'
            ? { ...ctx, rawSignalValue: -80 }
            : ctx.order.symbol === 'QQQ'
              ? { ...ctx, rawSignalValue: -40 }
              : ctx,
      ),
    }
    const barlessLookbackObservation = {
      ...fix.owned.verified,
      snapshot: {
        ...fix.owned.verified.snapshot,
        bars: fix.owned.verified.snapshot.bars.filter((b) => Date.parse(b.eventAt) !== prevMs),
      },
    }
    const basket = Result.getOrThrow(
      selectFundedXenonBasket(
        barlessLookbackObservation,
        cap,
        counterPlan,
        (sym) => {
          const req = batch.requestsBySymbol.get(sym)
          return req === undefined ? undefined : { request: req, rawResponse: batch.responsesBySymbol.get(sym) }
        },
        { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS },
      ),
    )
    // Verify negative aligned return (counter-directional SHORT with rawSignalValue=+200) produces negative edge
    // and minimum floor weight, never +200 via Math.abs, so MSFT outranks counter-directional AMD on equal quality.
    const counterWeight = computeV60P2LegAllocationWeight({
      alignedReturnBpsMicros: -200n * V60_P2_BPS_MICROS,
      spreadBpsMicros: 2n * V60_P2_BPS_MICROS,
      roundTripFeeBpsMicros: 1n * V60_P2_BPS_MICROS,
      stopDistanceBps: 150n,
      compositeQualityMicros: 800_000n,
    })
    expect(counterWeight.costAdjustedEdgeBpsMicros).toBe(-205n * V60_P2_BPS_MICROS)
    expect(counterWeight.weightFloorApplied).toBe(true)
    expect(counterWeight.weightMicros).toBe(V60_P2_MIN_ALLOCATION_WEIGHT_MICROS)
    expect(basket.selected.map((s) => s.symbol)).toEqual(['MSFT'])
  })

  test('charges full round-trip spread (2x quoted spread) matching observed ranking', async () => {
    const wide = computeV60P2LegAllocationWeight({
      alignedReturnBpsMicros: 70n * V60_P2_BPS_MICROS,
      spreadBpsMicros: 20n * V60_P2_BPS_MICROS,
      roundTripFeeBpsMicros: 0n,
      stopDistanceBps: 150n,
      compositeQualityMicros: 800_000n,
    })
    const tight = computeV60P2LegAllocationWeight({
      alignedReturnBpsMicros: 40n * V60_P2_BPS_MICROS,
      spreadBpsMicros: 1n * V60_P2_BPS_MICROS,
      roundTripFeeBpsMicros: 0n,
      stopDistanceBps: 150n,
      compositeQualityMicros: 800_000n,
    })
    expect(wide.costAdjustedEdgeBpsMicros).toBe(30n * V60_P2_BPS_MICROS)
    expect(tight.costAdjustedEdgeBpsMicros).toBe(38n * V60_P2_BPS_MICROS)
    expect(tight.weightMicros).toBeGreaterThan(wide.weightMicros)

    // End-to-end: on equal Jev quality, MSFT (45bp gross, 2bp spread -> 41bp edge)
    // beats AMD (70bp gross, 20bp spread -> 30bp edge).
    const fix = makeWaterfillFixture({
      minute: 180,
      shortAllowed: false,
      priceFor: () => 100,
      retFor: (s) => (s === 'AMD' ? 70 : s === 'MSFT' ? 45 : s === 'QQQ' ? 25 : 10),
      spreadHalfFor: (s) => (s === 'AMD' ? 0.1 : 0.01),
      volumeFor: () => 50_000,
    })
    const batch = await buildBatchResultForFixture(fix, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (_sym, req) => makeV59Response(req, HIGH_QUALITY),
    })
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
    expect(target.selectedSymbols).toEqual(['MSFT'])
  })

  test('scales aligned gross return by remaining hold horizon before subtracting fixed costs', async () => {
    const horizon45 = 549_557n // Math.round(Math.sqrt(45 / 149) * 1_000_000)
    const wideLate = computeV60P2LegAllocationWeight({
      alignedReturnBpsMicros: 60n * V60_P2_BPS_MICROS,
      spreadBpsMicros: 20n * V60_P2_BPS_MICROS,
      roundTripFeeBpsMicros: 0n,
      stopDistanceBps: 150n,
      compositeQualityMicros: 800_000n,
      horizonScaleMicros: horizon45,
    })
    const tightLate = computeV60P2LegAllocationWeight({
      alignedReturnBpsMicros: 90n * V60_P2_BPS_MICROS,
      spreadBpsMicros: 5n * V60_P2_BPS_MICROS,
      roundTripFeeBpsMicros: 0n,
      stopDistanceBps: 150n,
      compositeQualityMicros: 800_000n,
      horizonScaleMicros: horizon45,
    })
    expect(wideLate.costAdjustedEdgeBpsMicros).toBe(-7_026_580n)
    expect(wideLate.weightFloorApplied).toBe(true)
    expect(tightLate.costAdjustedEdgeBpsMicros).toBe(39_460_130n)
    expect(tightLate.weightFloorApplied).toBe(false)

    // At m=285 (44/149m remaining, sqrt ≈ 0.5434):
    // AMD (110bp gross, 20bp spread): 110*0.5434 - 40 = +19.77bp (survives, wide spread heavily penalized)
    // MSFT (75bp gross, 2bp spread): 75*0.5434 - 4 = +36.75bp (beats AMD on horizon-scaled fixed-cost edge!)
    const fix = makeWaterfillFixture({
      minute: 285,
      shortAllowed: false,
      priceFor: () => 100,
      retFor: (s) => (s === 'AMD' ? 110 : s === 'MSFT' ? 75 : s === 'QQQ' ? 50 : 10),
      spreadHalfFor: (s) => (s === 'AMD' ? 0.1 : 0.01),
      volumeFor: () => 50_000,
    })
    const batch = await buildBatchResultForFixture(fix, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (_sym, req) => makeV59Response(req, HIGH_QUALITY),
    })
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
    expect(target.selectedSymbols).toEqual(['MSFT'])
  })

  test('low-quality (< 0.75) held P2 full water-fill does not trigger spurious shrinkage on legs 2 and 3', async () => {
    const leaderQuality = {
      catalyst: 0.75,
      excursion: 0.75,
      exhaustionChase: 0.18,
      adverseReversal: 0.18,
      brokenTape: 0.15,
      scoreProbs: { '0': 0.02, '1': 0.08, '2': 0.35, '3': 0.4, '4': 0.15 },
    } as const
    const peerQuality = {
      catalyst: 0.72,
      excursion: 0.72,
      exhaustionChase: 0.2,
      adverseReversal: 0.2,
      brokenTape: 0.18,
      scoreProbs: { '0': 0.03, '1': 0.1, '2': 0.4, '3': 0.35, '4': 0.12 },
    } as const
    const executed = await executeP2Sequential(
      {
        minute: 180,
        shortAllowed: false,
        priceFor: () => 100,
        retFor: (s) => (s === 'AMD' || s === 'MSFT' ? 95 : s === 'QQQ' ? 35 : 10),
        volumeFor: () => 50_000,
      },
      OBSERVED_TRIPLE_RISK_FLAGS,
      3,
      {
        responseFor: (sym, req) => makeV59Response(req, sym === 'QQQ' ? leaderQuality : peerQuality),
      },
    )
    expect(executed).toHaveLength(3)
    expect(executed[0]!.symbol).toBe('QQQ')
    // QQQ (weaker edge, slightly higher quality < 0.75) submits first with a smaller water-filled allocation.
    expect(executed[0]!.shares).toBeLessThan(executed[1]!.shares)
    const totalRemainingRisk = executed.reduce((sum, l) => sum + (l.stopLossMicros - l.entryFeeMicros), 0n)
    const sessionRiskCap = (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 400n) / 10_000n
    expect(totalRemainingRisk).toBeLessThanOrEqual(sessionRiskCap)
    expect(totalRemainingRisk).toBeGreaterThan((sessionRiskCap * 95n) / 100n)
    for (const leg of executed) {
      const roundTripped = Result.getOrThrow(
        Schema.decodeUnknownResult(JevEntryTargetSchema)(JSON.parse(JSON.stringify(leg.target))),
      )
      expect(Result.getOrThrow(canonicalHashV1Result(roundTripped))).toBe(
        Result.getOrThrow(canonicalHashV1Result(leg.target)),
      )
    }
  }, 20_000)

  test('preflight preserves a full waterfill before checking whole-share affordability', async () => {
    const requested = async (allocated: bigint) => {
      const fix = makeWaterfillFixture({
        minute: 181,
        xenonFilledSymbols: ['QQQ'],
        xenonFilledWaterfillQuantities: { QQQ: (allocated * quantityScale).toString() },
        held: [
          {
            symbol: 'QQQ',
            quantityAtoms: (-10n * quantityScale).toString(),
            marketPriceMicros: '99650000',
            averageEntryPriceMicros: '99650000',
            stopPriceMicros: '104000000',
            stopLimitPriceMicros: '104200000',
            profitLimitPriceMicros: '85000000',
          },
        ],
        priceFor: (symbol) => (symbol === 'AMD' ? 3_500 : 100),
        retFor: (s) => -(s === 'AMD' ? 120 : s === 'NVDA' ? 95 : s === 'MSFT' ? 90 : s === 'QQQ' ? 35 : 15),
      })
      const batch = await buildBatchResultForFixture(fix, OBSERVED_TRIPLE_RISK_FLAGS, {
        responseFor: (_sym, req) => makeV59Response(req, HIGH_QUALITY),
      })
      return batch.calledSymbols
    }
    expect(await requested(20n)).toEqual(['MSFT', 'NVDA'])
    expect(await requested(10n)).toEqual(['AMD', 'MSFT'])
  })

  test('v60HeldP2ScaleCapPpb still shrinks on genuine partial fill or absent persisted waterfill quantity', () => {
    const fix = makeWaterfillFixture({ minute: 180, shortAllowed: false, priceFor: () => 100, retFor: () => 95 })
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fix.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const order = plan.fullOriginatingOrders.find((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')!
    const cap = entryCapacity(fix.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })!
    const heldEntryMicros = order.bracketMicros.entryLimitPriceMicros
    const heldShares = 400n
    const positions = [
      {
        schemaVersion: 'bayn.position.v2' as const,
        accountId: fix.portfolio.brokerState.account.accountId,
        symbol: order.symbol,
        quantityAtoms: (heldShares * quantityScale).toString(),
        averageEntryPriceMicros: heldEntryMicros.toString(),
        costBasisMicros: (heldShares * heldEntryMicros).toString(),
        marketPriceMicros: heldEntryMicros.toString(),
        marketValueMicros: (heldShares * heldEntryMicros).toString(),
        unrealizedPnlMicros: '0',
        observedAt: fix.observedAt,
      },
    ]
    const baseInput = {
      protocol: fix.protocol,
      feeAt: fix.snapshot.manifest.rangeEndAt,
      equityMicros: cap.equityMicros,
      maxSymbolExposureMicros: cap.maxSymbolExposureMicros!,
      perOrderRiskBudgetMicros: cap.perOrderRiskBudgetMicros,
      positions,
      heldOrders: [order],
      useExecutableRiskCap: true,
      snapshot: fix.snapshot,
    }
    // 1. Absent persisted waterfill quantity -> shrinks.
    expect(Result.getOrThrow(v60HeldP2ScaleCapPpb(baseInput))).toBeLessThan(600_000_000n)
    // 2. Persisted allocated quantity > filled quantity (partial fill) -> shrinks.
    expect(
      Result.getOrThrow(
        v60HeldP2ScaleCapPpb({
          ...baseInput,
          waterfillAllocatedQuantities: { [order.symbol]: (800n * quantityScale).toString() },
        }),
      ),
    ).toBeLessThan(600_000_000n)
    // 3. Persisted allocated quantity === filled quantity (full water-fill) -> exempt (1.0).
    expect(
      Result.getOrThrow(
        v60HeldP2ScaleCapPpb({
          ...baseInput,
          waterfillAllocatedQuantities: { [order.symbol]: (heldShares * quantityScale).toString() },
        }),
      ),
    ).toBe(1_000_000_000n)
  })

  test('unlocks rolling V60 P2 alongside verified prior-window protected holdings while staying fail-closed on unattributed holdings and respecting caps', async () => {
    // Reproduces Dec 30 midday: 2 prior-window protected positions (IWM + INTC SHORT) leave 2 of 4 slots
    // and >50% of 400bp risk budget idle. Rolling P2 at m=180 must admit up to 2 new uncorrelated legs
    // (never re-entering IWM/INTC, never exceeding maxConcurrentPositions=4 or 400bp session risk).
    const priorHeld: readonly HeldPositionSpec[] = [
      {
        symbol: 'IWM',
        quantityAtoms: (-100n * quantityScale).toString(),
        marketPriceMicros: '100000000',
        averageEntryPriceMicros: '100000000',
        stopPriceMicros: '101500000',
        stopLimitPriceMicros: '101700000',
        profitLimitPriceMicros: '85000000',
      },
      {
        symbol: 'INTC',
        quantityAtoms: (-100n * quantityScale).toString(),
        marketPriceMicros: '100000000',
        averageEntryPriceMicros: '100000000',
        stopPriceMicros: '101500000',
        stopLimitPriceMicros: '101700000',
        profitLimitPriceMicros: '85000000',
      },
    ]

    const executed = await executeP2Sequential(
      {
        minute: 180,
        shortAllowed: true,
        priceFor: () => 100,
        retFor: (s) =>
          s === 'AMD' ? -120 : s === 'MSFT' ? -95 : s === 'QQQ' ? -35 : s === 'IWM' ? -45 : s === 'INTC' ? -140 : -15,
        held: priorHeld,
        xenonFilledSymbols: [],
      },
      OBSERVED_TRIPLE_RISK_FLAGS,
      4,
    )

    // Exactly 2 new legs fill the remaining 2 of 4 concurrent slots (IWM and INTC are excluded).
    expect(executed.length).toBe(2)
    expect(executed.map((leg) => leg.symbol)).not.toContain('IWM')
    expect(executed.map((leg) => leg.symbol)).not.toContain('INTC')
    expect(new Set(executed.map((leg) => leg.symbol)).size).toBe(2)
    // Total stop risk across both prior-window positions + both new legs stays within 400bp ($3,720.21).
    const priorCap = entryCapacity(
      makeWaterfillFixture({
        minute: 180,
        shortAllowed: true,
        priceFor: () => 100,
        held: priorHeld,
      }).owned.verified,
      { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS },
    )!
    const newStopRiskMicros = executed.reduce((sum, leg) => sum + leg.stopLossMicros, 0n)
    expect(newStopRiskMicros).toBeGreaterThan(0n)
    expect(priorCap.heldOpenRiskMicros + newStopRiskMicros).toBeLessThanOrEqual(
      (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 400n) / 10_000n,
    )

    // Negative control 1: foreign non-terminal order without intentId fails closed -> 0 orders.
    const protectedFix = makeWaterfillFixture({
      minute: 180,
      shortAllowed: true,
      priceFor: () => 100,
      retFor: (s) => (s === 'AMD' ? -120 : s === 'MSFT' ? -95 : s === 'QQQ' ? -35 : -15),
      held: priorHeld.slice(0, 1),
      xenonFilledSymbols: [],
    })
    const foreignOrders = protectedFix.owned.verified.portfolio.brokerState.orders.map(
      ({ intentId: _omitted, ...rest }) => rest,
    )
    const foreignPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(
        {
          ...protectedFix.owned.verified,
          portfolio: {
            ...protectedFix.owned.verified.portfolio,
            brokerState: {
              ...protectedFix.owned.verified.portfolio.brokerState,
              orders: foreignOrders,
            },
          },
        },
        { graceMinutes: 2, featureFlags: OBSERVED_TRIPLE_RISK_FLAGS },
      ),
    )
    expect(foreignPlan.orders).toEqual([])
    expect(foreignPlan.observedP2ShortPeers).toEqual([])

    // Negative control 2: opening minute m=1 with prior-window protected position STILL fails closed -> 0 orders.
    const openingFix = makeWaterfillFixture({
      minute: 1,
      shortAllowed: true,
      priceFor: () => 100,
      retFor: () => 30,
      held: priorHeld.slice(0, 1),
      xenonFilledSymbols: [],
    })
    const openingPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(openingFix.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    expect(openingPlan.orders).toEqual([])
  })
})
