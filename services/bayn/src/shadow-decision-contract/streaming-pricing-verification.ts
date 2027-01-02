import { Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { type ExitPositionSide } from '../execution/exit-pricing'
import { MarketKind, instrumentMarket } from '../instruments'
import { JevEntryExclusion } from '../jev/batch'
import { JevContractError } from '../jev/contract'
import { jevEntryQuoteMaximumAgeMs } from '../jev/decision'
import { jevProtectiveQuoteIsFresh } from '../jev/exit'
import {
  isJevProtocolV62OrNewer,
  usesTimedAlphaFilter,
  usesXenonExecutionParityV2,
  usesXenonJevSystemOneFilter,
} from '../jev/protocol-features'
import { isMegaCapShortLiquidityTierSymbol } from '../jev/short-liquidity-gate'
import {
  TradeAnchoredEntrySide,
  evaluateTradeAnchoredEntryPrice,
  evaluateTrailing5sTradeBucketTiming,
  isTradeAnchoredEntryPolicyV2,
  isValidTrailing5sTradeBucketValues,
} from '../jev/trade-anchored-entry'
import { jevEntryPriceAllowances } from '../jev/entry-economics'
import { jevEntryQuoteExclusion, prior1mBarVolumeWholeShares } from '../jev/trading-signals'
import {
  shortLiquidityGatePolicyForProtocol,
  tradeAnchoredEntryPolicyForProtocol,
  v59XenonTradeAnchoredEntryPolicy,
} from '../jev/v47-equity-policy'
import {
  computeV62AdaptiveEntryCollarBps,
  displayedSpreadBpsFromQuoteMicros,
  resolveV62ClosingPricingPlan,
} from '../jev/v62-risk-policy'
import { IntradaySnapshotPurpose, sameIntradaySource } from '../market-data/intraday/model'
import { decodeIntradayBarRows, decodeIntradayTradeRows } from '../market-data/intraday/rows'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { normalizeBar, normalizeTrade } from '../market-data/intraday/verification'
import { MarketSourcesSchema } from '../market-data/streaming/raw-events'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isContinuousMarket, regularEquitySessions, sameMarketHours } from '../market-hours'
import { quantityFromNumber } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { isIntradayAlphaTarget, isProtectedEntryTarget } from '../strategy/runtime-decision'
import { strictParseOptions } from '../schemas'
import { planTargets, TargetPlanStatus, TargetPlannerInputSchema } from '../target-planner/index'
import { deriveTargetPlannerHashes, parseTargetPlannerFacts, derivePlannedTargetFacts } from '../target-planner/facts'
import { preflightTargetPlan, assembleExecutableTargetPlan, finalizeTargetPlan } from '../target-planner/planning'
import { utcInstantFromEpochMillis } from '../time'
import {
  effectiveClosingExitPricingPolicy,
  evaluateGuardedEquityClosingQuote,
  extractSnapshotClosingAnchors,
  type SnapshotClosingAnchors,
} from './closing-anchors'
import {
  isSnapshotExecutionMarketDataBinding,
  reconstructBoundIntradaySnapshot,
  sameStrings,
  type SnapshotExecutionMarketDataBinding,
} from './market-data-binding'
import { executionDecisionPlannerInput, type ExecutionDecisionValidationMaterial } from './types'

export const entryQuoteAgeLimit = (document: ExecutionDecisionValidationMaterial, eventAt: string, limit: number) =>
  isProtectedEntryTarget(document.strategyDecision)
    ? jevEntryQuoteMaximumAgeMs(document.strategyDecision, eventAt, limit)
    : limit

export const quoteBoundLiquidationSnapshotIssues = (
  document: ExecutionDecisionValidationMaterial,
  binding: SnapshotExecutionMarketDataBinding,
): readonly Schema.FilterIssue[] => {
  const executionSession = document.executionSession
  const observedAtEpoch = Date.parse(document.createdAt)
  const rangeEndEpoch = Math.floor(observedAtEpoch / 60_000) * 60_000
  const expectedRangeEndAt = utcInstantFromEpochMillis(rangeEndEpoch)
  const expectedRangeStartAt = utcInstantFromEpochMillis(rangeEndEpoch - 60_000)
  const timingIssues: Schema.FilterIssue[] = []
  if (binding.observedAt !== document.createdAt) {
    timingIssues.push({
      path: ['bindings', 'executionMarketData', 'observedAt'],
      issue: 'quote-bound liquidation observation must equal the close decision instant',
    })
  }
  if (binding.rangeStartAt !== expectedRangeStartAt || binding.rangeEndAt !== expectedRangeEndAt) {
    timingIssues.push({
      path: ['bindings', 'executionMarketData', 'rangeEndAt'],
      issue: 'quote-bound liquidation must bind the exact completed one-minute window at the close decision instant',
    })
  }
  if (
    executionSession === undefined ||
    binding.sessionDate !== executionSession.executionSession.date ||
    !sameMarketHours(binding.calendar, executionSession.calendar)
  ) {
    timingIssues.push({
      path: ['bindings', 'executionMarketData', 'calendar'],
      issue: 'quote-bound liquidation market data must match the persisted execution session and calendar',
    })
  }
  const rows = document.decisionMarketDataRows
  if (rows === undefined) {
    return [
      ...timingIssues,
      {
        path: ['decisionMarketDataRows'],
        issue: 'quote-bound liquidation requires the exact archive rows that produced its reference prices',
      },
    ]
  }
  const snapshot = reconstructBoundIntradaySnapshot(binding, rows)
  if (snapshot === undefined) {
    return [
      ...timingIssues,
      {
        path: ['decisionMarketDataRows'],
        issue: 'quote-bound liquidation archive rows must reproduce the exact bound market-data snapshot',
      },
    ]
  }
  const referencePrices = document.plannerInput?.referencePrices
  if (referencePrices?.schemaVersion !== 'bayn.intraday-snapshot-reference-prices.v1') {
    return [
      ...timingIssues,
      {
        path: ['plannerInput', 'referencePrices'],
        issue: 'quote-bound liquidation requires archive-bound intraday reference prices',
      },
    ]
  }

  const exitTarget =
    document.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5' ? document.strategyDecision : undefined
  const v62PassivePlan = (() => {
    if (exitTarget === undefined || !isJevProtocolV62OrNewer(exitTarget.evidence.protocol)) return undefined
    const evaluatedMs = Date.parse(document.createdAt)
    const exitObservedMs = Date.parse(exitTarget.observedAt)
    const elapsedCloseMs =
      Number.isFinite(evaluatedMs) && Number.isFinite(exitObservedMs) ? Math.max(0, evaluatedMs - exitObservedMs) : 0
    const regular =
      executionSession === undefined || isContinuousMarket(executionSession.calendar)
        ? undefined
        : regularEquitySessions(executionSession.calendar).find(
            ({ date }) => date === executionSession.executionSession.date,
          )
    const sessionCloseAt =
      regular !== undefined && regular.closeAt < executionSession!.executionSession.closeAt
        ? regular.closeAt
        : executionSession?.executionSession.closeAt
    const regularCloseMs = sessionCloseAt === undefined ? Number.NaN : Date.parse(sessionCloseAt)
    const flatLeadMs = exitTarget.evidence.protocol.flattenBeforeCloseMinutes * 60_000
    const isEodFlatten =
      (sessionCloseAt !== undefined && document.createdAt >= sessionCloseAt) ||
      (Number.isFinite(evaluatedMs) && Number.isFinite(regularCloseMs) && evaluatedMs >= regularCloseMs - flatLeadMs)
    const portfolio = exitTarget.evidence.portfolio
    const profitExitRequested = portfolio.purpose === 'MANAGE' && portfolio.profitExitRequested === true
    const plan = resolveV62ClosingPricingPlan({
      exitReason: exitTarget.reason,
      profitExitRequested,
      isEodFlatten,
      elapsedCloseMs,
      policyMaxAdverseSlippageBps: document.riskPolicy?.maxAdverseSlippageBps ?? 25,
    })
    return plan.urgency === 'PASSIVE_TIMED' ? plan : undefined
  })()

  const corroboration = document.closeCorroborationSnapshot
  let corroborationSnapshot: StrategyMarketSnapshot | undefined
  if (corroboration !== undefined) {
    if (v62PassivePlan === undefined || document.plannerInput?.protectionClose === undefined) {
      return [
        ...timingIssues,
        {
          path: ['closeCorroborationSnapshot'],
          issue: 'close corroboration snapshot is only valid for a v62 passive protection-release close',
        },
      ]
    }
    const bindingMatches =
      corroboration.binding.schemaVersion === binding.schemaVersion &&
      corroboration.binding.purpose === IntradaySnapshotPurpose.EntryPricing &&
      sameIntradaySource(binding, corroboration.binding) &&
      corroboration.binding.sessionDate === binding.sessionDate &&
      sameMarketHours(corroboration.binding.calendar, binding.calendar) &&
      corroboration.binding.observedAt === binding.observedAt &&
      corroboration.binding.rangeStartAt === binding.rangeStartAt &&
      corroboration.binding.rangeEndAt === binding.rangeEndAt &&
      corroboration.binding.maximumQuoteAgeMs === binding.maximumQuoteAgeMs &&
      corroboration.binding.minimumWatermarkLagMs === binding.minimumWatermarkLagMs &&
      sameStrings(corroboration.binding.symbols, binding.symbols) &&
      (binding.schemaVersion !== 'bayn.execution-market-data-binding.v4' ||
        (corroboration.binding.schemaVersion === 'bayn.execution-market-data-binding.v4' &&
          corroboration.binding.streaming.runId === binding.streaming.runId &&
          corroboration.binding.streaming.sourceManifestHash === binding.streaming.sourceManifestHash &&
          corroboration.binding.streaming.regeneratedFeaturesRecordedAtMs ===
            binding.streaming.regeneratedFeaturesRecordedAtMs &&
          corroboration.binding.streaming.regeneratedTechnicalFeaturesRecordedAtMs ===
            binding.streaming.regeneratedTechnicalFeaturesRecordedAtMs &&
          Schema.toEquivalence(MarketSourcesSchema)(
            corroboration.binding.streaming.marketSources,
            binding.streaming.marketSources,
          ) &&
          corroboration.binding.streaming.deliveryModel.description === binding.streaming.deliveryModel.description))
    if (!bindingMatches) {
      return [
        ...timingIssues,
        {
          path: ['closeCorroborationSnapshot'],
          issue: 'close corroboration snapshot must match the bound liquidation market source, session, and timing',
        },
      ]
    }
    corroborationSnapshot = reconstructBoundIntradaySnapshot(corroboration.binding, corroboration.rows)
    if (corroborationSnapshot === undefined) {
      return [
        ...timingIssues,
        {
          path: ['closeCorroborationSnapshot'],
          issue: 'close corroboration archive rows must reproduce the exact bound corroborating snapshot',
        },
      ]
    }
  }

  const verifiedQuotes: {
    readonly symbol: string
    readonly quote: NonNullable<(typeof snapshot.latestQuotes)[string]>
    readonly bidMicros: bigint
    readonly askMicros: bigint
    readonly rawBid: bigint
    readonly rawAsk: bigint
  }[] = []
  for (const symbol of binding.symbols) {
    const quote = snapshot.latestQuotes[symbol]
    if (quote === undefined) {
      return [
        ...timingIssues,
        {
          path: ['decisionMarketDataRows', 'quotes'],
          issue: `quote-bound liquidation archive rows must include the verified closing quote for ${symbol}`,
        },
      ]
    }
    if (!jevProtectiveQuoteIsFresh(quote, binding.observedAt, binding.maximumQuoteAgeMs)) {
      return [
        ...timingIssues,
        {
          path: ['decisionMarketDataRows', 'quotes'],
          issue: `quote-bound liquidation archive quote for ${symbol} is outside the freshness window`,
        },
      ]
    }
    const converted = Result.all({
      bid: priceNumberToMicros(quote.bidPrice, `bid price for ${symbol}`, 'DOWN'),
      ask: priceNumberToMicros(quote.askPrice, `ask price for ${symbol}`, 'UP'),
    })
    if (Result.isFailure(converted) || converted.success.bid <= 0n || converted.success.ask <= 0n) {
      return [
        ...timingIssues,
        {
          path: ['decisionMarketDataRows', 'quotes'],
          issue: `quote-bound liquidation archive price for ${symbol} is outside the exact price domain`,
        },
      ]
    }
    verifiedQuotes.push({
      symbol,
      quote,
      bidMicros: converted.success.bid,
      askMicros: converted.success.ask,
      rawBid: quantizeInstrumentPriceMicros(symbol, converted.success.bid, 'DOWN'),
      rawAsk: quantizeInstrumentPriceMicros(symbol, converted.success.ask, 'UP'),
    })
  }

  let passiveLimitsBySymbol:
    | ReadonlyMap<string, { readonly side: ExitPositionSide; readonly limit: bigint }>
    | undefined
  if (v62PassivePlan !== undefined) {
    const effectivePolicy = effectiveClosingExitPricingPolicy(snapshot, v62PassivePlan.guardedExitPolicy)
    const anchorOptions = {
      maximumTradeAgeMs: effectivePolicy.maximumTradeAgeMs,
      tightQuoteAnchorSpreadBps: effectivePolicy.tightSpreadThresholdBps,
    }
    const snapshotAnchors = extractSnapshotClosingAnchors(snapshot, binding.symbols, anchorOptions)
    const positions =
      executionDecisionPlannerInput(document)?.brokerState.positions ??
      document.plannerInput?.brokerState?.positions ??
      []
    const evaluatePassivePass = (
      supplementalAnchors?: SnapshotClosingAnchors,
    ):
      | {
          readonly ok: true
          readonly limitsBySymbol: Map<string, { readonly side: ExitPositionSide; readonly limit: bigint }>
        }
      | { readonly ok: false; readonly missingVerifiedAnchor: boolean } => {
      const limitsBySymbol = new Map<string, { readonly side: ExitPositionSide; readonly limit: bigint }>()
      for (const entry of verifiedQuotes) {
        if (instrumentMarket(entry.symbol) !== MarketKind.Equity) continue
        const held = positions.find((position) => position.symbol === entry.symbol)
        const positionSide: ExitPositionSide = held !== undefined && BigInt(held.quantityAtoms) < 0n ? 'SHORT' : 'LONG'
        const guarded = evaluateGuardedEquityClosingQuote({
          symbol: entry.symbol,
          positionSide,
          urgency: 'PASSIVE_TIMED',
          observedAt: binding.observedAt,
          quote: {
            bidPriceMicros: entry.bidMicros,
            askPriceMicros: entry.askMicros,
            eventAt: entry.quote.eventAt,
            ingestedAt: entry.quote.ingestedAt,
          },
          bidSize: entry.quote.bidSize,
          askSize: entry.quote.askSize,
          maximumQuoteAgeMs: binding.maximumQuoteAgeMs,
          policy: effectivePolicy,
          snapshotAnchors,
          ...(supplementalAnchors === undefined ? {} : { supplementalAnchors }),
        })
        if (Result.isFailure(guarded)) {
          return {
            ok: false,
            missingVerifiedAnchor:
              guarded.failure._tag === 'GuardedPricingFailure' &&
              guarded.failure.cause.reason === 'MISSING_VERIFIED_ANCHOR',
          }
        }
        limitsBySymbol.set(entry.symbol, {
          side: positionSide,
          limit: guarded.success.limitPriceMicros,
        })
      }
      return { ok: true, limitsBySymbol }
    }

    const primaryPass = evaluatePassivePass()
    if (primaryPass.ok) {
      if (corroboration !== undefined) {
        return [
          ...timingIssues,
          {
            path: ['closeCorroborationSnapshot'],
            issue:
              'close corroboration snapshot is only valid when the bound liquidation snapshot lacks a verified anchor',
          },
        ]
      }
      passiveLimitsBySymbol = primaryPass.limitsBySymbol
    } else if (primaryPass.missingVerifiedAnchor && corroborationSnapshot !== undefined) {
      const corroborationAnchors = extractSnapshotClosingAnchors(corroborationSnapshot, binding.symbols, anchorOptions)
      if (
        Object.keys(corroborationAnchors.trades).length === 0 &&
        Object.keys(corroborationAnchors.priorBarCloseMicros).length === 0
      ) {
        return [
          ...timingIssues,
          {
            path: ['plannerInput', 'referencePrices'],
            issue: 'quote-bound liquidation passive exit price could not be verified',
          },
        ]
      }
      const corroboratedPass = evaluatePassivePass(corroborationAnchors)
      if (!corroboratedPass.ok) {
        return [
          ...timingIssues,
          {
            path: ['plannerInput', 'referencePrices'],
            issue: 'quote-bound liquidation passive exit price could not be verified',
          },
        ]
      }
      passiveLimitsBySymbol = corroboratedPass.limitsBySymbol
    } else {
      return [
        ...timingIssues,
        {
          path: ['plannerInput', 'referencePrices'],
          issue: 'quote-bound liquidation passive exit price could not be verified',
        },
      ]
    }
  }

  for (const entry of verifiedQuotes) {
    let expectedBid = entry.rawBid.toString()
    let expectedAsk = entry.rawAsk.toString()
    const passive = passiveLimitsBySymbol?.get(entry.symbol)
    if (passive !== undefined) {
      if (passive.side === 'LONG') {
        expectedBid = passive.limit.toString()
        if (passive.limit > entry.rawAsk) expectedAsk = expectedBid
      } else {
        expectedAsk = passive.limit.toString()
        if (passive.limit < entry.rawBid) expectedBid = expectedAsk
      }
    }
    if (
      referencePrices.bidPriceMicros[entry.symbol] !== expectedBid ||
      referencePrices.askPriceMicros[entry.symbol] !== expectedAsk ||
      referencePrices.priceMicros[entry.symbol] !== expectedAsk
    ) {
      return [
        ...timingIssues,
        {
          path: ['plannerInput', 'referencePrices'],
          issue: 'quote-bound liquidation reference prices must match its exact verified archive rows',
        },
      ]
    }
  }
  return timingIssues
}

export const streamingPricingEvidenceIssues = (
  document: ExecutionDecisionValidationMaterial,
  reconstructedSnapshot?: StrategyMarketSnapshot,
): readonly Schema.FilterIssue[] => {
  const binding = document.bindings.executionMarketData
  if (
    (binding?.schemaVersion !== 'bayn.execution-market-data-binding.v3' &&
      binding?.schemaVersion !== 'bayn.execution-market-data-binding.v4') ||
    binding.purpose !== IntradaySnapshotPurpose.EntryPricing
  )
    return []
  const rows = document.executionMarketDataRows
  const buckets = rows?.trailing5sTradeBuckets
  let expectedBucketCount = 0
  const tradeAnchoredSymbols = new Set<string>()
  const snapshot =
    reconstructedSnapshot ?? (rows === undefined ? undefined : reconstructBoundIntradaySnapshot(binding, rows))
  if (snapshot === undefined)
    return [
      { path: ['executionMarketDataRows'], issue: 'streaming execution prices require their reproducible input cut' },
    ]
  const plannerInput = document.plannerInput
  const prices = plannerInput?.referencePrices
  const terms =
    document.plannerInput !== undefined && 'executionTerms' in document.plannerInput
      ? document.plannerInput.executionTerms
      : undefined
  if (
    plannerInput === undefined ||
    prices?.schemaVersion !== 'bayn.intraday-snapshot-reference-prices.v1' ||
    terms === undefined
  )
    return [{ path: ['plannerInput'], issue: 'streaming execution requires quote-bound planner inputs' }]
  const target = document.strategyDecision
  const isIntradayAlpha = isIntradayAlphaTarget(target)
  const alphaBarCloses = isIntradayAlpha
    ? Result.gen(function* () {
        const rangeEndAt = target.evidence.observation.manifest['rangeEndAt']
        if (typeof rangeEndAt !== 'string')
          return yield* Result.fail(
            new JevContractError({ message: 'Intraday alpha observation manifest lacks rangeEndAt' }),
          )
        const expectedBarMs = Date.parse(rangeEndAt) - 60_000
        const decodedBars = yield* decodeIntradayBarRows(target.evidence.observation.rows.bars)
        const bars = yield* Result.all(decodedBars.map(normalizeBar))
        const closes = new Map<string, { readonly bid: bigint; readonly ask: bigint }>()
        for (const bar of bars) {
          if (Date.parse(bar.eventAt) !== expectedBarMs) continue
          if (!Number.isFinite(bar.close) || bar.close <= 0) continue
          const bid = quantizeInstrumentPriceMicros(
            bar.symbol,
            yield* priceNumberToMicros(bar.close, `bar close for ${bar.symbol}`, 'DOWN'),
            'DOWN',
          )
          const ask = quantizeInstrumentPriceMicros(
            bar.symbol,
            yield* priceNumberToMicros(bar.close, `bar close for ${bar.symbol}`, 'UP'),
            'UP',
          )
          if (bid > 0n && ask > 0n) closes.set(bar.symbol, { bid, ask })
        }
        return closes
      })
    : undefined
  if (alphaBarCloses !== undefined && Result.isFailure(alphaBarCloses))
    return [{ path: ['strategyDecision', 'evidence'], issue: 'intraday alpha bar evidence is invalid' }]
  for (const symbol of binding.symbols) {
    const quote = snapshot.latestQuotes[symbol]
    if (quote === undefined)
      return [{ path: ['executionMarketDataRows'], issue: `missing executable quote for ${symbol}` }]
    const maximumQuoteAgeMs = entryQuoteAgeLimit(document, quote.eventAt, binding.maximumQuoteAgeMs)
    if (!jevProtectiveQuoteIsFresh(quote, binding.observedAt, maximumQuoteAgeMs))
      return [
        { path: ['executionMarketDataRows'], issue: `streaming quote for ${symbol} is outside the freshness window` },
      ]
    const values = Result.all({
      bid: priceNumberToMicros(quote.bidPrice, 'streaming bid', 'DOWN'),
      ask: priceNumberToMicros(quote.askPrice, 'streaming ask', 'UP'),
      bidSize: quantityFromNumber(quote.bidSize),
      askSize: quantityFromNumber(quote.askSize),
    })
    if (Result.isFailure(values))
      return [{ path: ['executionMarketDataRows'], issue: 'streaming quote exceeds exact numeric bounds' }]
    const { bid, ask, bidSize, askSize } = values.success
    const anchoredTarget =
      !isIntradayAlpha &&
      isProtectedEntryTarget(target) &&
      (usesTimedAlphaFilter(target.evidence.observation.protocol) ||
        usesXenonExecutionParityV2(target.evidence.observation.protocol) ||
        isJevProtocolV62OrNewer(target.evidence.observation.protocol)) &&
      instrumentMarket(symbol) === MarketKind.Equity &&
      target.selectedSymbols.includes(symbol)
        ? target
        : undefined
    const quoteExclusion = anchoredTarget !== undefined ? jevEntryQuoteExclusion(quote) : undefined
    const wideSpreadAnchor =
      anchoredTarget !== undefined &&
      quoteExclusion !== undefined &&
      Result.isSuccess(quoteExclusion) &&
      quoteExclusion.success === JevEntryExclusion.Spread
        ? Result.gen(function* () {
            const plan = anchoredTarget.exitPolicy.plans[symbol]
            if (plan === undefined)
              return yield* Result.fail(new JevContractError({ message: `Missing exit plan for ${symbol}` }))
            const short = isShortExitPlan(plan)
            const expectedPricingBarMs = Date.parse(snapshot.manifest.rangeEndAt) - 60_000
            const rangeEndAt = anchoredTarget.evidence.observation.manifest['rangeEndAt']
            const expectedDecisionBarMs = typeof rangeEndAt === 'string' ? Date.parse(rangeEndAt) - 60_000 : NaN
            let latestTrade: (typeof snapshot.trades)[number] | undefined
            for (const trade of snapshot.trades) {
              if (trade.symbol !== symbol) continue
              if (latestTrade === undefined || compareIntradayInstants(latestTrade.eventAt, trade.eventAt) <= 0)
                latestTrade = trade
            }
            if (latestTrade === undefined) {
              const decisionTrades = yield* decodeIntradayTradeRows(
                anchoredTarget.evidence.observation.rows.trades,
              ).pipe(Result.flatMap((tradeRows) => Result.all(tradeRows.map(normalizeTrade))))
              for (const trade of decisionTrades) {
                if (trade.symbol !== symbol) continue
                if (latestTrade === undefined || compareIntradayInstants(latestTrade.eventAt, trade.eventAt) <= 0)
                  latestTrade = trade
              }
            }
            if (latestTrade === undefined)
              return yield* Result.fail(new JevContractError({ message: `Missing fresh trade for ${symbol}` }))
            const pricingBar = snapshot.bars.find(
              (entry) => entry.symbol === symbol && Date.parse(entry.eventAt) === expectedPricingBarMs,
            )
            const bar =
              pricingBar ??
              (yield* decodeIntradayBarRows(anchoredTarget.evidence.observation.rows.bars).pipe(
                Result.flatMap((barRows) => Result.all(barRows.map(normalizeBar))),
              )).find((entry) => entry.symbol === symbol && Date.parse(entry.eventAt) === expectedDecisionBarMs)
            if (bar === undefined || !Number.isFinite(bar.close) || bar.close <= 0)
              return yield* Result.fail(new JevContractError({ message: `Missing completed bar close for ${symbol}` }))
            const tradeMicros = yield* priceNumberToMicros(latestTrade.price, 'trade', 'NEAREST')
            const barCloseMicros = yield* priceNumberToMicros(bar.close, `bar close for ${symbol}`, 'NEAREST')
            const policy = isJevProtocolV62OrNewer(anchoredTarget.evidence.observation.protocol)
              ? v59XenonTradeAnchoredEntryPolicy
              : tradeAnchoredEntryPolicyForProtocol(anchoredTarget.evidence.observation.protocol)
            const useV2 = isTradeAnchoredEntryPolicyV2(policy)
            const bucket = buckets?.[symbol]
            if (useV2 && buckets !== undefined) {
              expectedBucketCount++
              if (bucket === undefined) {
                return yield* Result.fail(
                  new JevContractError({ message: `Invalid execution trade range for ${symbol}` }),
                )
              }
              if (bucket !== null) {
                const timing = evaluateTrailing5sTradeBucketTiming(
                  bucket,
                  snapshot.manifest.observedAt,
                  policy.maximumTradeAgeMs,
                )
                if (
                  !isValidTrailing5sTradeBucketValues(bucket) ||
                  (timing.status !== 'FRESH' && timing.status !== 'UNTIMED')
                ) {
                  return yield* Result.fail(
                    new JevContractError({ message: `Invalid execution trade range for ${symbol}` }),
                  )
                }
              }
            }
            const anchored = yield* Result.try({
              try: () =>
                evaluateTradeAnchoredEntryPrice({
                  policy,
                  observation: {
                    symbol,
                    side: short ? TradeAnchoredEntrySide.Short : TradeAnchoredEntrySide.Long,
                    feed: snapshot.manifest.feed,
                    observedAt: snapshot.manifest.observedAt,
                    quote: {
                      bidPriceMicros: bid.toString(),
                      askPriceMicros: ask.toString(),
                      eventAt: quote.eventAt,
                      ...(quote.ingestedAt === undefined ? {} : { ingestedAt: quote.ingestedAt }),
                    },
                    freshTrade: {
                      priceMicros: tradeMicros.toString(),
                      eventAt: latestTrade.eventAt,
                      ...(latestTrade.ingestedAt === undefined ? {} : { ingestedAt: latestTrade.ingestedAt }),
                    },
                    completedBarClosePriceMicros: barCloseMicros.toString(),
                    ...(useV2 ? { prior1mVolumeShares: prior1mBarVolumeWholeShares(bar.volume) } : {}),
                    ...(bucket === undefined || bucket === null ? {} : { trailing5sTradeBucket: bucket }),
                    stopPriceMicros: plan.levels.stopPriceMicros,
                    takeProfitPriceMicros: plan.levels.profitLimitPriceMicros,
                  },
                }),
              catch: (cause) =>
                new JevContractError({ message: `Trade-anchored verification failed for ${symbol}`, cause }),
            })
            if (!anchored.admitted || anchored.entryLimitPriceMicros === null)
              return yield* Result.fail(new JevContractError({ message: `Trade-anchored gate rejected ${symbol}` }))
            return { short, entryLimitPriceMicros: anchored.entryLimitPriceMicros } as const
          })
        : undefined
    if (wideSpreadAnchor !== undefined && Result.isFailure(wideSpreadAnchor))
      return [
        {
          path: ['executionMarketDataRows'],
          issue: `trade-anchored entry price could not be reproduced for ${symbol}`,
        },
      ]
    if (isProtectedEntryTarget(target) && target.selectedSymbols.includes(symbol)) {
      const plan = target.exitPolicy.plans[symbol]
      const short = plan !== undefined && isShortExitPlan(plan)
      if (isIntradayAlpha || wideSpreadAnchor !== undefined) {
        const twoSided = bid > 0n && ask > 0n
        if (
          plan === undefined ||
          (twoSided &&
            (short
              ? bid >= BigInt(plan.levels.stopPriceMicros) && ask >= BigInt(plan.levels.stopPriceMicros)
              : bid <= BigInt(plan.levels.stopPriceMicros) && ask <= BigInt(plan.levels.stopPriceMicros))) ||
          (twoSided &&
            (short
              ? bid <= BigInt(plan.levels.profitLimitPriceMicros) && ask <= BigInt(plan.levels.profitLimitPriceMicros)
              : bid >= BigInt(plan.levels.profitLimitPriceMicros) && ask >= BigInt(plan.levels.profitLimitPriceMicros)))
        )
          return [
            {
              path: ['executionMarketDataRows'],
              issue: 'entry pricing must remain strictly between the selected stop and profit target',
            },
          ]
      } else {
        // Match compileJevEntry at the exact executable closing side before price quantization.
        if (
          plan === undefined ||
          (short ? ask >= BigInt(plan.levels.stopPriceMicros) : bid <= BigInt(plan.levels.stopPriceMicros)) ||
          (short
            ? ask <= BigInt(plan.levels.profitLimitPriceMicros)
            : bid >= BigInt(plan.levels.profitLimitPriceMicros))
        )
          return [
            {
              path: ['executionMarketDataRows'],
              issue: 'entry pricing must remain strictly between the selected stop and profit target',
            },
          ]
      }
    }
    const increment = BigInt(plannerInput.precision.quantityIncrementAtoms)
    const shortLiquidityGate = isProtectedEntryTarget(target)
      ? shortLiquidityGatePolicyForProtocol(target.evidence.observation.protocol)
      : undefined
    const skipDisplayedBidSizeCheck =
      shortLiquidityGate !== undefined && isMegaCapShortLiquidityTierSymbol(symbol, shortLiquidityGate)
    if (isIntradayAlpha) {
      const barClose = alphaBarCloses?.success.get(symbol)
      if (
        barClose === undefined ||
        prices.bidPriceMicros[symbol] !== barClose.bid.toString() ||
        prices.askPriceMicros[symbol] !== barClose.ask.toString() ||
        prices.priceMicros[symbol] !== prices.askPriceMicros[symbol]
      )
        return [
          {
            path: ['plannerInput'],
            issue: `intraday alpha entry price does not match the verified completed bar close for ${symbol}`,
          },
        ]
    } else if (wideSpreadAnchor !== undefined && Result.isSuccess(wideSpreadAnchor)) {
      tradeAnchoredSymbols.add(symbol)
      const quantizedBid = quantizeInstrumentPriceMicros(symbol, bid, 'DOWN')
      const quantizedAsk = quantizeInstrumentPriceMicros(symbol, ask, 'UP')
      const anchoredLimit = BigInt(wideSpreadAnchor.success.entryLimitPriceMicros)
      const expectedBid = (
        wideSpreadAnchor.success.short ? anchoredLimit : quantizedBid > anchoredLimit ? anchoredLimit : quantizedBid
      ).toString()
      const expectedAsk = (
        wideSpreadAnchor.success.short ? (quantizedAsk < anchoredLimit ? anchoredLimit : quantizedAsk) : anchoredLimit
      ).toString()
      if (
        prices.bidPriceMicros[symbol] !== expectedBid ||
        prices.askPriceMicros[symbol] !== expectedAsk ||
        prices.priceMicros[symbol] !== expectedAsk ||
        askSize === 0n ||
        bidSize === 0n ||
        (!skipDisplayedBidSizeCheck &&
          BigInt(terms.maximumSellQuantityAtoms[symbol] ?? '0') > (bidSize / increment) * increment)
      )
        return [
          {
            path: ['plannerInput'],
            issue: `trade-anchored entry price or displayed quantity does not match verified quote/trade for ${symbol}`,
          },
        ]
    } else if (
      prices.bidPriceMicros[symbol] !== quantizeInstrumentPriceMicros(symbol, bid, 'DOWN').toString() ||
      prices.askPriceMicros[symbol] !== quantizeInstrumentPriceMicros(symbol, ask, 'UP').toString() ||
      prices.priceMicros[symbol] !== prices.askPriceMicros[symbol] ||
      (BigInt(terms.maximumBuyQuantityAtoms[symbol] ?? '0') > 0n && (askSize === 0n || bidSize === 0n)) ||
      (!skipDisplayedBidSizeCheck &&
        BigInt(terms.maximumSellQuantityAtoms[symbol] ?? '0') > (bidSize / increment) * increment)
    )
      return [
        {
          path: ['plannerInput'],
          issue: `streaming price or displayed quantity does not match the verified quote for ${symbol}`,
        },
      ]
    for (const delta of document.deltaRisk) {
      const facts = delta.facts
      if (
        facts?.state.marketDataSymbol === symbol &&
        facts.state.entryQuote !== undefined &&
        (facts.state.entryQuote.eventAt !== quote.eventAt ||
          facts.state.entryQuote.maximumAgeMs !==
            entryQuoteAgeLimit(document, quote.eventAt, binding.maximumQuoteAgeMs))
      )
        return [
          { path: ['deltaRisk'], issue: `streaming entry deadline does not bind the verified quote for ${symbol}` },
        ]
    }
  }
  if (buckets !== undefined && (expectedBucketCount === 0 || Object.keys(buckets).length !== expectedBucketCount))
    return [{ path: ['executionMarketDataRows'], issue: 'trade ranges must cover exactly the wide V2 entries' }]
  if (
    !isIntradayAlpha &&
    isProtectedEntryTarget(target) &&
    isJevProtocolV62OrNewer(target.evidence.observation.protocol) &&
    document.targetPlan.intentTargets.length > 0 &&
    document.riskPolicy !== undefined
  ) {
    const collarIssues: Schema.FilterIssue[] = []
    const expectedCollars: number[] = []
    for (const intentTarget of document.targetPlan.intentTargets) {
      const symbol = intentTarget.symbol
      const displayedSpreadBps = displayedSpreadBpsFromQuoteMicros(
        prices.bidPriceMicros[symbol],
        prices.askPriceMicros[symbol],
      )
      const expectedCollarBps = tradeAnchoredSymbols.has(symbol)
        ? 0
        : computeV62AdaptiveEntryCollarBps({
            allTradeAnchored: false,
            maximumEntryLimitSlippageBps: jevEntryPriceAllowances(target.evidence.observation.protocol, symbol)
              .limitSlippageBps,
            maxAdverseSlippageBps: document.riskPolicy.maxAdverseSlippageBps,
            ...(displayedSpreadBps === undefined ? {} : { displayedSpreadBps }),
          })
      expectedCollars.push(expectedCollarBps)
      if (document.entryLimitSlippageBpsBySymbol?.[symbol] !== expectedCollarBps) {
        collarIssues.push({
          path: ['entryLimitSlippageBpsBySymbol', symbol],
          issue: `v62 per-symbol entry collar for ${symbol} must match the verified quote and trade-anchor evidence`,
        })
      }
    }
    if (document.entryLimitSlippageBps !== Math.max(0, ...expectedCollars)) {
      collarIssues.push({
        path: ['entryLimitSlippageBps'],
        issue: 'v62 scalar entry limit allowance must equal the maximum verified per-symbol entry collar',
      })
    }
    if (collarIssues.length > 0) return collarIssues
  }
  return []
}

export const recordedPlanMatches = (
  input: NonNullable<ReturnType<typeof executionDecisionPlannerInput>>,
  decision: ExecutionDecisionValidationMaterial['strategyDecision'],
  plan: ExecutionDecisionValidationMaterial['targetPlan'],
): boolean => {
  if (input.entryRestriction === undefined) {
    const replay = planTargets(input)
    return Result.isSuccess(replay) && replay.success.outputHash === plan.outputHash
  }

  // Only archived receipts carry this field. Reproduce preflight and liquidity blocks before comparing hashes.
  if (
    input.entryRestriction !== 'P2_SHADOW_ONLY' ||
    plan.status === TargetPlanStatus.Planned ||
    decision?.schemaVersion !== 'bayn.jev-entry-target.v7' ||
    !usesXenonJevSystemOneFilter(decision.evidence.observation.protocol) ||
    decision.selectedSymbols.length !== 1 ||
    input.strategyName !== 'jev' ||
    input.protectionClose !== undefined ||
    (input.executionTerms.executionPurpose !== undefined && input.executionTerms.executionPurpose !== 'disjoint-entry')
  )
    return false
  const symbol = decision.selectedSymbols[0]!
  const source = decision.exitPolicy.plans[symbol]?.levels.source
  if (source === undefined || !('setup' in source) || source.setup !== 'XENON_V2D' || !source.tag.startsWith('P2_'))
    return false
  if (
    Object.keys(input.targetWeights).length !== 1 ||
    !(symbol in input.targetWeights) ||
    input.brokerState.positions.some((position) => position.symbol === symbol && BigInt(position.quantityAtoms) !== 0n)
  )
    return false
  const { entryRestriction: _, ...current } = input
  const decoded = Schema.decodeUnknownResult(TargetPlannerInputSchema, strictParseOptions)(current)
  if (Result.isFailure(decoded)) return false
  const hashes = deriveTargetPlannerHashes(input)
  if (Result.isFailure(hashes)) return false
  const facts = parseTargetPlannerFacts(decoded.success, hashes.success)
  const block = preflightTargetPlan(facts)
  const reproduced =
    block === undefined
      ? Result.map(derivePlannedTargetFacts(facts), (targets) =>
          assembleExecutableTargetPlan(
            facts,
            targets.map((item) => ({
              ...item,
              delta: 0n,
              target: { ...item.target, targetQuantityAtoms: item.target.currentQuantityAtoms },
            })),
          ),
        )
      : Result.succeed(block)
  const verified = Result.flatMap(reproduced, finalizeTargetPlan)
  return Result.isSuccess(verified) && verified.success.outputHash === plan.outputHash
}

export const targetPlannerEvidenceIssues = (
  document: ExecutionDecisionValidationMaterial,
): readonly Schema.FilterIssue[] => {
  const input = executionDecisionPlannerInput(document)
  const executionMarketData = document.bindings.executionMarketData
  const requiresQuoteBoundLiquidationEvidence =
    isSnapshotExecutionMarketDataBinding(executionMarketData) &&
    executionMarketData.purpose === 'LIQUIDATION' &&
    document.targetPlan.executionTerms?.priceReference === 'verified-adverse-quote-boundary'
  if (input === undefined) {
    if (document.plannerInput !== undefined)
      return [
        {
          path: ['plannerInput', 'brokerState'],
          issue: 'planner evidence requires its exact broker state or a verified entry observation',
        },
      ]
    return requiresQuoteBoundLiquidationEvidence
      ? [
          {
            path: ['plannerInput'],
            issue: 'quote-bound liquidation requires persisted target-planner evidence',
          },
        ]
      : []
  }

  const issues: Schema.FilterIssue[] = []
  if (
    input.strategyName !== document.bindings.strategyName ||
    input.cycleId !== document.bindings.cycleId ||
    input.decisionHash !== document.bindings.strategyDecisionHash ||
    input.policyHash !== document.bindings.policyHash ||
    input.accountId !== document.bindings.accountId ||
    input.observedAt !== document.createdAt ||
    input.submissionCutoffAt !== document.submissionCutoffAt
  ) {
    issues.push({
      path: ['plannerInput'],
      issue: 'persisted target-planner evidence must match the execution decision identity and timing',
    })
  }

  const planningBrokerStateHash = reconciledStateHash({
    account: input.brokerState.account,
    positions: input.brokerState.positions,
    positionsObservedAt: input.brokerState.positionsObservedAt,
    orders: input.brokerState.orders,
    ordersObservedAt: input.brokerState.ordersObservedAt,
    ...(input.brokerState.settledOrderTail === undefined
      ? {}
      : { settledOrderTail: input.brokerState.settledOrderTail }),
    accountingHash: input.brokerState.accountingHash,
  })
  if (
    Result.isFailure(planningBrokerStateHash) ||
    planningBrokerStateHash.success !== document.bindings.planningBrokerStateHash ||
    input.brokerState.reconciliation.reconciliationId !== document.bindings.reconciliationId ||
    input.brokerState.reconciliation.contentHash !== document.bindings.reconciliationHash
  ) {
    issues.push({
      path: ['plannerInput', 'brokerState'],
      issue: 'persisted target-planner evidence must match the exact reconciled broker state',
    })
  }

  if (
    input.protectionClose !== undefined &&
    (document.strategyDecision?.schemaVersion !== 'bayn.jev-exit-target.v5' ||
      document.bindings.authorityGenerationHash !== input.protectionClose.authorityGenerationHash ||
      document.orderedIntentIds.length !== 1)
  ) {
    issues.push({
      path: ['plannerInput', 'protectionClose'],
      issue: 'a protection release must bind one Jev exit intent under the current authority generation',
    })
  }
  if (!recordedPlanMatches(input, document.strategyDecision, document.targetPlan)) {
    issues.push({
      path: ['targetPlan'],
      issue: 'persisted target-planner evidence must reproduce the exact target plan',
    })
  }
  return issues
}
