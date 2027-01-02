import {
  hasRiskSymmetryProtocol,
  isJevProtocolV55OrNewer,
  isJevProtocolV56OrNewer,
  usesTimedAlphaFilter,
} from './protocol-features'
import { IntradayBenchmarkEvidencePolicy } from '../market-data/intraday/model'
import { exchangeSessions, isContinuousMarket, regularEquitySessions, type MarketHours } from '../market-hours'
import { jevPositionExitPolicy } from './exit-policy'
import { jevEntryEconomics } from './entry-economics'
import { entryCompletionFixture, chartAssessmentsFixture, fixtureEntryAnswers } from './entry-inference.test-support'
import { EntrySetup, makeEntryProposals } from './entry-proposals'
import { makeNativeChartEvidence } from './chart-evidence'
import { entryProposalExitPlan } from './strategy-exit-plan'
import { makeJevTradingSignalRequest } from './trading-signals'
import type { VerifiedStrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { Result, Schema } from 'effect'
import { IsoDateSchema } from '../schemas'

import {
  AccountStatus,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TimeInForce,
  type Fill,
  type Position,
  type Order,
} from '../execution/contracts'
import { canonicalHashV1Result } from '../hash'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { makeJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import {
  decodeChartJevProtocol,
  defaultJevProtocolDocument,
  retainedJevProtocolV46Document,
  retainedJevProtocolV40Document,
  type JevProtocol,
} from './protocol'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { makeIntradayCycleDraft } from '../cycle/runner/calendar-decisions'
import { makeStrategyProtocolHashResult } from '../contracts'
import { jevBehaviorHashForProtocol } from './protocol'
import { prepareJevRequest, decodeJevResponse } from './contract'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  makeJevBatchResult,
  type JevBatchPlan,
} from './batch'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { makeJevTradingSignalBatch } from './trading-signals'
import { jevHistoryStartMs } from './observation-query'

export const withObservedEntryBars = <
  Raw extends {
    readonly bars: readonly {
      readonly symbol: string
      readonly eventAt: string
      readonly open: number
      readonly high: number
      readonly low: number
    }[]
    readonly latestQuotes: Readonly<Record<string, { readonly bidPrice: number; readonly askPrice: number }>>
  },
>(
  raw: Raw,
  protocol: Pick<{ readonly schemaVersion: string }, 'schemaVersion'>,
  shortFavored = false,
): Raw => {
  const firstMinute =
    isJevProtocolV55OrNewer(protocol) && raw.bars.length > 0
      ? (() => {
          const latestMs = Date.parse(raw.bars.at(-1)!.eventAt)
          const chartStartMs = latestMs - 29 * 60_000
          return raw.bars.find((bar) => Date.parse(bar.eventAt) >= chartStartMs)?.eventAt ?? raw.bars[0]?.eventAt
        })()
      : raw.bars[0]?.eventAt
  return {
    ...raw,
    bars: raw.bars.map((bar) => {
      const quote = raw.latestQuotes[bar.symbol]
      return bar.symbol !== 'SPY' && bar.eventAt === firstMinute
        ? {
            ...bar,
            high: Math.max(
              bar.high,
              hasRiskSymmetryProtocol(protocol) && quote !== undefined
                ? quote.askPrice *
                    (shortFavored
                      ? 1.04
                      : protocol.schemaVersion === 'bayn.jev.protocol.v43' ||
                          protocol.schemaVersion === 'bayn.jev.protocol.v44' ||
                          protocol.schemaVersion === 'bayn.jev.protocol.v45' ||
                          usesTimedAlphaFilter(protocol)
                        ? 1.045
                        : 1.035)
                : bar.open * 1.05,
            ),
            low: Math.min(
              bar.low,
              hasRiskSymmetryProtocol(protocol) && quote !== undefined
                ? quote.bidPrice * (shortFavored ? 0.94 : 0.97)
                : bar.open * 0.95,
            ),
          }
        : bar
    }),
  }
}

export const nativeJevMarketInputs = (
  purpose: JevPurpose,
  observedAt: string | undefined,
  protocolDocument: unknown = defaultJevProtocolDocument,
  calendar?: ReturnType<typeof streamingFixtureRequest>['calendar'],
  momentum = true,
) => {
  const base = streamingFixtureRequest()
  const protocol = Result.getOrThrow(decodeChartJevProtocol(protocolDocument))
  const equity = protocol.marketProfiles.find((profile) => profile.feed === 'iex')
  if (equity === undefined) throw new Error('Expected the exact equity source profile')
  const selectedCalendar = calendar ?? base.calendar
  const selectedDate = Schema.decodeUnknownSync(IsoDateSchema)(
    calendar === undefined ? base.sessionDate : (exchangeSessions(calendar)[0]?.date ?? base.sessionDate),
  )
  const end =
    Math.floor((Date.parse(observedAt ?? base.observedAt) - protocol.decisionDelaySeconds * 1000) / 60_000) * 60_000
  const timedQuery = {
    ...base,
    universeId: equity.universeId,
    universeSymbolHash: equity.universeSymbolHash,
    universe: equity.universe,
    calendar: selectedCalendar,
    sessionDate: selectedDate,
    ...(protocol.candidateEvidencePolicy === undefined
      ? {}
      : { candidateEvidencePolicy: protocol.candidateEvidencePolicy }),
    observedAt: observedAt ?? base.observedAt,
    minimumWatermarkLagMs: protocol.decisionDelaySeconds * 1000,
    rangeStartAt:
      isJevProtocolV55OrNewer(protocol) && !isContinuousMarket(selectedCalendar)
        ? (regularEquitySessions(selectedCalendar).find((entry) => entry.date === selectedDate)?.openAt ??
          new Date(
            jevHistoryStartMs(selectedCalendar, selectedDate, end, protocol.lookbackMinutes.equity),
          ).toISOString())
        : new Date(
            jevHistoryStartMs(
              selectedCalendar,
              selectedDate,
              end,
              isContinuousMarket(selectedCalendar) ? protocol.lookbackMinutes.crypto : protocol.lookbackMinutes.equity,
            ),
          ).toISOString(),
    rangeEndAt: new Date(end).toISOString(),
  }
  const query =
    purpose === JevPurpose.Entry
      ? {
          ...timedQuery,
          symbols: [
            ...(momentum ? ['SPY'] : []),
            ...protocol.candidateSymbols.filter((symbol) =>
              equity.candidateSymbols.some((candidate) => candidate === symbol),
            ),
          ].sort(),
          ...(isJevProtocolV55OrNewer(protocol) && momentum
            ? {
                benchmarkEvidencePolicy: IntradayBenchmarkEvidencePolicy.OptionalSpyBars,
                benchmarkSymbols: ['SPY'],
              }
            : {}),
          candidateSymbols: protocol.candidateSymbols.filter((symbol) =>
            equity.candidateSymbols.some((candidate) => candidate === symbol),
          ),
        }
      : {
          ...timedQuery,
          symbols: ['AAPL', 'SPY'],
          ...(isJevProtocolV55OrNewer(protocol)
            ? {
                benchmarkEvidencePolicy: IntradayBenchmarkEvidencePolicy.OptionalSpyBars,
                benchmarkSymbols: ['SPY'],
              }
            : {}),
          candidateSymbols: ['AAPL'],
        }
  return { protocol, query }
}

export const nativeJevCycleDraft = (
  protocol: JevProtocol,
  calendar: MarketHours,
  accountId: string,
  cycleBindingId: string,
) => {
  const session = exchangeSessions(calendar)[0]
  const executionPolicy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(protocol.executionModel))
  if (session === undefined || executionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3')
    throw new Error('Native fixture requires an intraday session')
  return Result.getOrThrow(
    makeIntradayCycleDraft(
      {
        cycleBindingId,
        strategyName: 'jev',
        strategyProtocolHash: Result.getOrThrow(
          makeStrategyProtocolHashResult({
            name: 'jev',
            behaviorHash: jevBehaviorHashForProtocol(protocol),
            parameterHash: Result.getOrThrow(canonicalHashV1Result(protocol)),
            parameterSchemaVersion: protocol.schemaVersion,
          }),
        ),
        accountId,
        executionPolicy,
      },
      calendar,
      session,
    ),
  )
}

export const nativeJevFixture = (
  purpose: JevPurpose = JevPurpose.Entry,
  observedAt?: string,
  accountId = 'jev-native-test',
  protocolDocument: unknown = defaultJevProtocolDocument,
  cycleBindingId = 'a'.repeat(64),
  returns: Readonly<Record<string, number>> = { AAPL: 0.02, AMZN: 0.01 },
  calendar?: ReturnType<typeof streamingFixtureRequest>['calendar'],
  observedPriceChoices = true,
  momentum = true,
  shortFavored = false,
) => {
  const { protocol, query } = nativeJevMarketInputs(purpose, observedAt, protocolDocument, calendar, momentum)
  const {
    cut,
    query: snapshotQuery,
    snapshot,
  } = streamingFixtureFromRaw(
    (() => {
      const raw = makeIntradayMomentumTestSnapshot(
        protocol,
        query,
        returns,
        undefined,
        shortFavored ? { AAPL: isJevProtocolV56OrNewer(protocol) ? 500 : 250 } : {},
      )
      const alignedRaw = isJevProtocolV55OrNewer(protocol)
        ? {
            ...raw,
            bars: raw.bars.map((bar) => {
              if (Date.parse(bar.eventAt) !== Date.parse(query.rangeEndAt) - 60_000) return bar
              const close = shortFavored ? bar.open * 0.998 : bar.open * 1.002
              return {
                ...bar,
                close,
                high: Math.max(bar.high, close),
                low: Math.min(bar.low, close),
              }
            }),
          }
        : raw
      return observedPriceChoices ? withObservedEntryBars(alignedRaw, protocol, shortFavored) : alignedRaw
    })(),
    query,
  )
  const at = snapshot.manifest.observedAt
  const intentId = 'c'.repeat(64)
  const positions: Position[] =
    purpose === JevPurpose.Entry
      ? []
      : [
          {
            schemaVersion: 'bayn.position.v2',
            accountId,
            symbol: 'AAPL',
            quantityAtoms: '5000000000',
            averageEntryPriceMicros: '100000000',
            costBasisMicros: '500000000',
            marketPriceMicros: '102000000',
            marketValueMicros: '510000000',
            unrealizedPnlMicros: '10000000',
            observedAt: at,
          },
        ]
  const orders: Order[] =
    purpose === JevPurpose.Entry
      ? []
      : [
          {
            schemaVersion: 'bayn.order.v3',
            accountId,
            brokerOrderId: 'entry-order',
            clientOrderId: 'entry-client',
            intentId,
            symbol: 'AAPL',
            side: OrderSide.Buy,
            orderType: OrderType.Limit,
            timeInForce: TimeInForce.ImmediateOrCancel,
            quantityAtoms: '10000000000',
            filledQuantityAtoms: '5000000000',
            limitPriceMicros: '100000000',
            status: OrderStatus.Canceled,
            observedAt: at,
          },
        ]
  const entryFills: Fill[] = [3, 2].map((quantity, index) => ({
    schemaVersion: 'bayn.fill.v2',
    accountId,
    fillId: `fill-${index}`,
    brokerOrderId: 'entry-order',
    clientOrderId: 'entry-client',
    intentId,
    symbol: 'AAPL',
    side: OrderSide.Buy,
    quantityAtoms: String(quantity * 1_000_000_000),
    priceAtoms: '100000000000',
    feeMicros: '0',
    occurredAt: new Date(Date.parse(at) - 3 * 60_000).toISOString(),
  }))
  const material = {
    account: {
      schemaVersion: 'bayn.paper-account-snapshot.v2' as const,
      cryptoFeeTier: null,
      accountId,
      status: AccountStatus.Active,
      currency: 'USD' as const,
      cashMicros: '99500000000',
      equityMicros: '100010000000',
      buyingPowerMicros: '99500000000',
      observedAt: at,
    },
    positions,
    positionsObservedAt: at,
    orders,
    ordersObservedAt: at,
    accountingHash: 'd'.repeat(64),
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(material))
  const brokerState = {
    ...material,
    unknownOrderCount: 0,
    reconciliation: {
      schemaVersion: 'bayn.paper-reconciliation.v1' as const,
      reconciliationId: 'e'.repeat(64),
      accountId,
      expectedHash: stateHash,
      observedHash: stateHash,
      contentHash: Result.getOrThrow(canonicalHashV1Result(material)),
      status: ReconciliationStatus.Exact,
      discrepancies: [],
      reconciledAt: at,
    },
  }
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio(
      purpose === JevPurpose.Entry
        ? { purpose, brokerState }
        : {
            purpose,
            brokerState,
            entryDecisionHash: 'f'.repeat(64),
            exitPolicy: (() => {
              const economics = Result.getOrThrow(
                jevEntryEconomics({
                  feeAt: '2026-09-04T14:15:00.000Z',
                  cryptoFeeTier: null,

                  protocol,
                  symbol: 'AAPL',
                  bidMicros: 102_000_000n,
                  askMicros: 102_010_000n,
                  capitalMicros: material.account.equityMicros,
                }),
              )
              if (economics === null) throw new Error('Managed fixture requires a funded pre-entry plan')
              const chart = Result.getOrThrow(
                makeNativeChartEvidence({
                  symbol: 'AAPL',
                  windowEndAt: new Date(Math.floor(Date.parse(at) / 60_000) * 60_000 - 3 * 60_000).toISOString(),
                  bars: [
                    { minuteBeforeWindowEnd: 27, open: 102, high: 103, low: 99.75, close: 102, volume: 100 },
                    { minuteBeforeWindowEnd: 2, open: 102, high: 105.05, low: 101, close: 102, volume: 100 },
                    { minuteBeforeWindowEnd: 1, open: 102, high: 103, low: 101, close: 102, volume: 100 },
                  ],
                }),
              )
              const chartSource = {
                chart,
                protocol,
                funding: {
                  bidMicros: '102000000',
                  askMicros: '102010000',
                  capitalMicros: material.account.equityMicros,
                  cryptoFeeTier: null,
                },
              }
              const { proposals } = Result.getOrThrow(
                makeEntryProposals({
                  chart,
                  assessments: chartAssessmentsFixture(chartSource, at),
                  economics,
                  protocol,
                  bidMicros: 102_000_000n,
                  capitalMicros: material.account.equityMicros,
                }),
              )
              const proposal = proposals.find((value) => value.source.setup === EntrySetup.SupportRecovery)
              if (proposal === undefined) throw new Error('Managed fixture requires a source-anchored funded proposal')
              return jevPositionExitPolicy(protocol, { AAPL: entryProposalExitPlan(proposal) })
            })(),
            entryIntentIds: [intentId],
            protectionIntentIds: [],
            exitRequestedAt: null,
            profitExitRequested: false,
            entryFills,
            entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
            protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
          },
    ),
  )
  const draft = nativeJevCycleDraft(protocol, snapshot.manifest.calendar, accountId, cycleBindingId)
  const input = {
    cycleId: draft.identity.cycleId,
    authorityGenerationHash: 'b'.repeat(64),
    protocol,
    portfolio,
    snapshot,
  }
  const observation = Result.getOrThrow(makeJevObservation(input))

  return { protocol, portfolio, observation, snapshot, cut, query: snapshotQuery, entryFills, draft, input }
}

export const nativeJevInference = (input: unknown, at: string, supportsEntry = true, probability = 0.9) => {
  const { request, requestHash } = Result.getOrThrow(prepareJevRequest(input))
  const support = supportsEntry ? probability : 1 - probability
  const answers = fixtureEntryAnswers(request, (key) => (key.endsWith('_target_obstructed') ? 1 - support : support))
  const response = Result.getOrThrow(
    decodeJevResponse(request, { model: request.model, answers, usage: { input_tokens: 100, output_tokens: 25 } }),
  )
  return {
    requestHash,
    responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
    startedAt: at,
    completedAt: at,
    response,
  }
}

export const nativeJevDecisionEvidence = (
  fixture: Pick<ReturnType<typeof nativeJevFixture>, 'observation' | 'protocol'> = nativeJevFixture(),
  supportsEntry = true,
  probability = 0.9,
) => {
  const observation = fixture.observation.payload
  const at = new Date(Date.parse(observation.observedAt) + 100).toISOString()
  const batchPlan = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation,
      expiresAt: new Date(Date.parse(observation.observedAt) + fixture.protocol.inferenceValidityMs).toISOString(),
      planVersion: JevBatchPlanVersion.V8,
    }),
  )
  const batchResult = nativeJevBatchResult(batchPlan, at, () => supportsEntry, probability)
  return { observation, batchPlan, batchResult, decidedAt: at }
}

export const nativeJevBatchResult = (
  batchPlan: JevBatchPlan,
  at: string,
  supportsEntry: (symbol: string) => boolean = () => true,
  probability = 0.9,
) =>
  Result.getOrThrow(
    makeJevBatchResult(batchPlan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: batchPlan.batchId,
      completedAt: at,
      candidates: batchPlan.candidates.map((candidate) => {
        if (candidate.status === JevCandidatePlanStatus.Excluded)
          return { status: JevCandidateResultStatus.Excluded, symbol: candidate.symbol }
        const receipt = Result.getOrThrow(
          makeJevEvaluationReceipt(candidate.request, {
            schemaVersion: 'bayn.jev-evaluation-receipt.v3',
            requestId: candidate.request.requestId,
            startedAt: at,
            completedAt: at,
            outcome: {
              status: JevOutcome.Completed,
              completion: entryCompletionFixture(
                candidate.request,
                at,
                supportsEntry(candidate.symbol) ? probability : 1 - probability,
              ),
            },
          }),
        )
        const resolution = Result.getOrThrow(
          makeJevResolution(candidate.request, receipt, {
            schemaVersion: 'bayn.jev-evaluation-resolution.v1',
            requestId: candidate.request.requestId,
            status: JevResolutionStatus.Recorded,
            receiptHash: receipt.receiptHash,
          }),
        )
        return {
          status: JevCandidateResultStatus.Resolved,
          symbol: candidate.symbol,
          requestId: candidate.request.requestId,
          receipt,
          resolution,
        }
      }),
    }),
  )

export const flatJevPortfolioAt = (observedAt: string, accountId?: string) =>
  Result.gen(function* () {
    const prior = nativeJevFixture(JevPurpose.Entry, undefined, accountId).portfolio.brokerState
    const material = {
      account: { ...prior.account, observedAt },
      positions: [],
      orders: [],
      positionsObservedAt: observedAt,
      ordersObservedAt: observedAt,
      accountingHash: prior.accountingHash,
    }
    const hash = yield* reconciledStateHash(material)
    return yield* decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      brokerState: {
        ...material,
        unknownOrderCount: 0,
        reconciliation: { ...prior.reconciliation, reconciledAt: observedAt, expectedHash: hash, observedHash: hash },
      },
    })
  })

export const jevObservationForSnapshot = (
  snapshot: VerifiedStrategyMarketSnapshot,
  equityProtocol:
    | typeof defaultJevProtocolDocument
    | typeof retainedJevProtocolV46Document = defaultJevProtocolDocument,
) =>
  Result.gen(function* () {
    const portfolio = yield* flatJevPortfolioAt(snapshot.manifest.observedAt)
    const sourceProtocol =
      snapshot.manifest.universeId === 'torghut-core-equity-v2'
        ? retainedJevProtocolV40Document
        : isContinuousMarket(snapshot.manifest.calendar)
          ? retainedJevProtocolV46Document
          : equityProtocol
    const { candidateEvidencePolicy: _policy, ...parameters } = sourceProtocol
    const protocol = yield* decodeChartJevProtocol({
      ...parameters,
      maximumQuoteAgeMs: snapshot.manifest.maximumQuoteAgeMs,
      ...(snapshot.manifest.candidateEvidencePolicy === undefined
        ? {}
        : { candidateEvidencePolicy: snapshot.manifest.candidateEvidencePolicy }),
    })
    return yield* makeJevObservation({
      cycleId: 'a'.repeat(64),
      authorityGenerationHash: 'b'.repeat(64),
      protocol,
      portfolio,
      snapshot,
    })
  })

export const jevRequestForSnapshot = (snapshot: VerifiedStrategyMarketSnapshot, symbol: string) =>
  jevObservationForSnapshot(snapshot).pipe(
    Result.flatMap((observation) => makeJevTradingSignalRequest(observation.payload, symbol)),
  )

export const xenonOpeningPortfolioAt = (
  observedAt: string,
  options?: { readonly filledSymbol?: string; readonly filledSide?: 'LONG' | 'SHORT'; readonly filledShares?: bigint },
) => {
  const basePortfolio = Result.getOrThrow(flatJevPortfolioAt(observedAt))
  const accountId = basePortfolio.brokerState.account.accountId
  let portfolio = basePortfolio
  if (options?.filledSymbol !== undefined) {
    const isShort = options.filledSide === 'SHORT'
    const shares = options.filledShares ?? 100n
    const signedShares = isShort ? -shares : shares
    const qty = (signedShares * 1_000_000_000n).toString()
    const value = (signedShares * 100_000_000n).toString()
    const stopId = 'f'.repeat(64)
    const state = {
      ...basePortfolio.brokerState,
      positions: [
        {
          schemaVersion: 'bayn.position.v2' as const,
          accountId,
          symbol: options.filledSymbol,
          quantityAtoms: qty,
          averageEntryPriceMicros: '100000000',
          costBasisMicros: value,
          marketPriceMicros: '100000000',
          marketValueMicros: value,
          unrealizedPnlMicros: '0',
          observedAt,
        },
      ],
      orders: [
        {
          schemaVersion: 'bayn.order.v3' as const,
          accountId,
          symbol: options.filledSymbol,
          quantityAtoms: (shares * 1_000_000_000n).toString(),
          brokerOrderId: 'stop-1',
          clientOrderId: 'stop-1',
          intentId: stopId,
          side: isShort ? OrderSide.Buy : OrderSide.Sell,
          orderType: OrderType.StopLimit,
          timeInForce: TimeInForce.Day,
          filledQuantityAtoms: '0',
          limitPriceMicros: isShort ? '102000000' : '98000000',
          stopPriceMicros: isShort ? '101800000' : '98200000',
          status: OrderStatus.New,
          observedAt,
        },
      ],
    }
    const hash = Result.getOrThrow(reconciledStateHash(state))
    portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        concurrentDisjointPositions: true,
        brokerState: { ...state, reconciliation: { ...state.reconciliation, expectedHash: hash, observedHash: hash } },
      }),
    )
  }
  return portfolio
}
