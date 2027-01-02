import { describe, expect, test } from 'bun:test'
import { Deferred, Effect, Fiber, Option, Result, Scheduler } from 'effect'
import { TestClock } from 'effect/testing'

import { retryableOperationalError, type OperationalError } from '../errors'
import { canonicalHashV1Result } from '../hash'
import { reconciledStateHash } from '../reconciliation/broker-model'
import type { IntradayBar, IntradayMarketDataService, IntradayQuote } from '../market-data/intraday/model'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import {
  decodeRollingMarketFeature,
  featureBarContentHash,
  MarketFeatureContract,
  MarketFeatureDefinition,
  MarketFeatureSessionPolicy,
} from '../market-data/features/contract'
import { intradayInstantNanos } from '../market-data/intraday/time'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { KafkaBootstrapTimestampPolicy } from '../market-data/streaming/bootstrap'
import {
  emptyStreamingProjection,
  incorporateMarketRecord,
  incorporateRecordedMarketValue,
} from '../market-data/streaming/projection'
import { constructStreamingSnapshot, pendingBarRevisionAvailableAtForSnapshot } from '../market-data/streaming/snapshot'
import { retainedEquityMarketProfile } from './markets'
import { numberToMicros } from '../strategy/execution-model/fixed-point'
import { intradayMomentumFeatureTopic } from '../strategy/intraday-momentum/protocol'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import {
  fixtureStreamingReference,
  streamingFixture,
  streamingFixtureFromRaw,
  streamingFixtureRequest,
} from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'
import { JevClient, JevError } from './client'
import { authenticateJevResponse, decodeJevResponse, JevFailure, jevModel, prepareJevRequest } from './contract'
import { JevExitReason } from './exit'
import {
  isIncumbentExitAdviceFacts,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  JevExitAdviceStore,
  verifyJevExitAdviceTrigger,
  type ExitAdviceStepDispatch,
  type JevExitAdviceEvaluationRequest,
  type JevExitAdvicePositionHistory,
  type JevExitAdviceStoreRecordOutcomeInput,
} from './exit-advice'
import {
  compareJevExitUrgency,
  executeJevExitAdviceInference,
  prepareJevPositionExitConsultation,
  executeJevPositionExitConsultation,
  makeJevExitContextLoader,
  withExitAdviceAsyncDispatcher,
} from './exit-consultation'
import { decideJevPositionHold, type JevPositionHold } from './hold'
import { nativeJevCycleDraft, nativeJevFixture } from './native.test-support'
import { JevPurpose } from './portfolio'
import { candidateJevProtocolV60OrderFlowDocument, decodeJevProtocol } from './protocol'
import { jevObservationQuery, jevPricingQuery } from './runtime'
import { isShortExitPlan, type FundedEntryExitPlan } from '../strategy/funded-exit-plan'

const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))
const baseCalendar = streamingFixtureRequest().calendar
const accountId = 'v60-exit-consultation-test'
const authorityGenerationHash = '1'.repeat(64)

const makeAdviceResponse = (
  rawRequest: Parameters<typeof prepareJevRequest>[0],
  at: string,
  action: 'EXIT' | 'HOLD' = 'EXIT',
) => {
  const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
  const q = JEV_EXIT_ADVICE_QUESTION_NAMES
  const partQuestion = request.questions[q.participationQuality]
  const legend =
    partQuestion?.type === 'score'
      ? Object.fromEntries(partQuestion.criteria.map((description, index) => [String(index), description]))
      : {}
  const regime =
    action === 'EXIT'
      ? { favorable_continuation: 0.05, orderly_pullback: 0.05, stalled_drift: 0.15, adverse_reversal: 0.75 }
      : { favorable_continuation: 0.65, orderly_pullback: 0.2, stalled_drift: 0.1, adverse_reversal: 0.05 }
  const choice = action === 'EXIT' ? 'adverse_reversal' : 'favorable_continuation'
  const probs = { '0': 0.4, '1': 0.45, '2': 0.1, '3': 0.05, '4': 0 }
  const raw = {
    model: jevModel,
    answers: {
      [q.evidenceIdentifiable]: { type: 'noul', noul: 0.9 },
      [q.trajectoryRegime]: { type: 'choice', choice, confidence: 0.85, probabilities: regime },
      [q.thesisIntact]: { type: 'noul', noul: action === 'EXIT' ? 0.15 : 0.75 },
      [q.adverseReversalConfirmed]: { type: 'noul', noul: action === 'EXIT' ? 0.85 : 0.15 },
      [q.continuationLikely]: { type: 'noul', noul: action === 'EXIT' ? 0.15 : 0.75 },
      [q.participationQuality]: {
        type: 'score',
        score: Object.entries(probs).reduce((acc, [k, v]) => acc + Number(k) * v, 0),
        confidence: 0.9,
        probabilities: probs,
        legend,
      },
      [q.winnerExhaustion]: { type: 'noul', noul: 0.2 },
    },
    usage: { input_tokens: 410, output_tokens: 28 },
  }
  const decoded = Result.getOrThrow(decodeJevResponse(request, raw))
  const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
  return {
    requestHash,
    responseHash,
    startedAt: at,
    completedAt: at,
    response: authenticateJevResponse(requestHash, responseHash, decoded),
  }
}

const makeTrackingStore = () => {
  let historyReads = 0
  let claimCalls = 0
  const historyTimeouts: (number | undefined)[] = []
  const claimTimeouts: (number | undefined)[] = []
  const claimedKeys = new Set<string>()
  const claims: { readonly checkpointMinuteEndAt: string; readonly symbol: string; readonly requestId: string }[] = []
  const recorded: JevExitAdviceStoreRecordOutcomeInput[] = []
  const actionStatusByRequestId = new Map<
    string,
    'PENDING' | 'PROTECTION_CANCEL_ACCEPTED' | 'CLOSING_INTENT_COMMITTED'
  >()
  const store: JevExitAdviceStore['Service'] = {
    readPositionHistory: (input): Effect.Effect<JevExitAdvicePositionHistory> =>
      Effect.sync(() => {
        historyReads += 1
        historyTimeouts.push(input.timeoutMs)
        const matches = claims.filter((c) => c.symbol === input.symbol)
        const latest = matches
          .map((c) => c.checkpointMinuteEndAt)
          .toSorted()
          .at(-1)
        const pendingRow =
          input.observedAt === undefined
            ? undefined
            : recorded
                .filter(
                  (row) =>
                    row.request.cycleId === input.cycleId &&
                    row.entryDecisionHash === input.entryDecisionHash &&
                    row.request.symbol === input.symbol &&
                    row.action === 'EXIT' &&
                    row.facts !== undefined &&
                    row.subreason !== null &&
                    row.receipt.outcome.status === 'RECEIVED' &&
                    row.request.expiresAt > input.observedAt!,
                )
                .toSorted((a, b) => b.checkpointMinuteEndAt.localeCompare(a.checkpointMinuteEndAt))[0]
        return {
          evaluationCount: matches.length,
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
        claimCalls += 1
        claimTimeouts.push(input.timeoutMs)
        const key = `${input.request.cycleId}:${input.entryDecisionHash}:${input.request.symbol}:${input.checkpointMinuteEndAt}`
        if (claimedKeys.has(key)) return 'DUPLICATE' as const
        claimedKeys.add(key)
        claims.push({
          checkpointMinuteEndAt: input.checkpointMinuteEndAt,
          symbol: input.request.symbol,
          requestId: input.request.requestId,
        })
        return 'CLAIMED' as const
      }),
    recordOutcome: (input) =>
      Effect.sync(() => {
        recorded.push(input)
      }),
  }
  return {
    store,
    claims,
    recorded,
    historyTimeouts,
    claimTimeouts,
    actionStatusByRequestId,
    get historyReads() {
      return historyReads
    },
    get claimCalls() {
      return claimCalls
    },
  }
}

const buildScenarioHold = (options: {
  readonly fillAt: string
  readonly observedAt: string
  readonly bidPrice: number
  readonly askPrice: number
  readonly bidSize?: number
  readonly askSize?: number
  readonly symbol?: string
  readonly generationHash?: string
  readonly quantityShares?: number
  readonly activeStopPriceMicros?: string
  readonly barsOffset?: number
  readonly epochOverride?: string
  readonly closes?: readonly number[]
}) => {
  const symbol = options.symbol ?? 'AAPL'
  const native = nativeJevFixture(
    JevPurpose.Manage,
    options.fillAt,
    accountId,
    candidateJevProtocolV60OrderFlowDocument,
  )
  if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
  const baseSymbol = native.portfolio.entryFills[0]!.symbol
  const basePlan = native.portfolio.exitPolicy.plans[baseSymbol]!
  const basePos = native.portfolio.brokerState.positions.find((p) => p.symbol === baseSymbol)!
  const baseFill = native.portfolio.entryFills[0]!
  const entryMicros = BigInt(basePos.averageEntryPriceMicros)
  const entryPrice = Number(entryMicros) / 1_000_000
  const baseQtyAtomsBig = BigInt(basePos.quantityAtoms)
  const absBaseQtyAtomsBig = baseQtyAtomsBig < 0n ? -baseQtyAtomsBig : baseQtyAtomsBig
  const qtyShares = options.quantityShares ?? Number(absBaseQtyAtomsBig / 1_000_000_000n)
  const qtyAtomsBig = baseQtyAtomsBig < 0n ? -BigInt(qtyShares) * 1_000_000_000n : BigInt(qtyShares) * 1_000_000_000n
  const qtyAtoms = qtyAtomsBig.toString()
  const absQtyAtomsBig = qtyAtomsBig < 0n ? -qtyAtomsBig : qtyAtomsBig
  const exitPlan: FundedEntryExitPlan =
    symbol === baseSymbol &&
    options.activeStopPriceMicros === undefined &&
    absQtyAtomsBig <= BigInt(basePlan.maximumQuantityAtoms)
      ? basePlan
      : ({
          ...basePlan,
          maximumQuantityAtoms:
            absQtyAtomsBig > BigInt(basePlan.maximumQuantityAtoms)
              ? absQtyAtomsBig.toString()
              : basePlan.maximumQuantityAtoms,
          levels: {
            ...basePlan.levels,
            symbol,
            ...(options.activeStopPriceMicros === undefined ? {} : { stopPriceMicros: options.activeStopPriceMicros }),
          },
        } as FundedEntryExitPlan)
  const positions = [
    {
      ...basePos,
      symbol,
      quantityAtoms: qtyAtoms,
      costBasisMicros: ((absQtyAtomsBig * entryMicros) / 1_000_000_000n).toString(),
      marketValueMicros: ((absQtyAtomsBig * entryMicros) / 1_000_000_000n).toString(),
      observedAt: options.observedAt,
    },
  ]
  const absBaseStr = absBaseQtyAtomsBig.toString()
  const orders = native.portfolio.brokerState.orders
    .map((order) =>
      order.symbol === baseSymbol
        ? {
            ...order,
            symbol,
            ...(order.quantityAtoms === absBaseStr ? { quantityAtoms: absQtyAtomsBig.toString() } : {}),
            filledQuantityAtoms:
              order.filledQuantityAtoms === absBaseStr ? absQtyAtomsBig.toString() : order.filledQuantityAtoms,
            observedAt: options.observedAt,
          }
        : { ...order, observedAt: options.observedAt },
    )
    .toSorted((a, b) => a.brokerOrderId.localeCompare(b.brokerOrderId))
  const account = {
    ...native.portfolio.brokerState.account,
    observedAt: options.observedAt,
  }
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account,
      positions,
      positionsObservedAt: options.observedAt,
      orders,
      ordersObservedAt: options.observedAt,
      accountingHash: native.portfolio.brokerState.accountingHash,
    }),
  )
  const portfolio = {
    ...native.portfolio,
    brokerState: {
      ...native.portfolio.brokerState,
      account,
      positions,
      positionsObservedAt: options.observedAt,
      orders,
      ordersObservedAt: options.observedAt,
      reconciliation: {
        ...native.portfolio.brokerState.reconciliation,
        expectedHash: stateHash,
        observedHash: stateHash,
        reconciledAt: options.observedAt,
      },
    },
    entryFills: [
      {
        ...baseFill,
        symbol,
        quantityAtoms: absQtyAtomsBig.toString(),
        occurredAt: options.fillAt,
      },
    ],
    ...(qtyAtomsBig !== baseQtyAtomsBig
      ? {
          entryInventoryDebit: {
            quantityAtoms: absQtyAtomsBig.toString(),
            costBasisMicros: ((absQtyAtomsBig * entryMicros) / 1_000_000_000n).toString(),
          },
        }
      : {}),
    exitPolicy: {
      ...native.portfolio.exitPolicy,
      plans: { [symbol]: exitPlan },
    },
  }
  const cycle = {
    ...native.draft,
    identity: { ...native.draft.identity },
    window: { ...native.draft.window },
  }
  const pricingQuery = Result.getOrThrow(
    jevPricingQuery(
      { identity: cycle.identity, window: cycle.window },
      v60,
      baseCalendar,
      options.observedAt,
      [symbol],
      IntradaySnapshotPurpose.Liquidation,
    ),
  )
  const raw = makeIntradayMomentumTestSnapshot(v60, { ...pricingQuery, archiveWatermarks: [] }, { [symbol]: 0 })
  const quotes: IntradayQuote[] = raw.quotes.map((q) =>
    q.symbol === symbol
      ? {
          ...q,
          bidPrice: options.bidPrice,
          askPrice: options.askPrice,
          bidSize: options.bidSize ?? 500,
          askSize: options.askSize ?? 500,
          eventAt: options.observedAt,
          ingestedAt: options.observedAt,
        }
      : q,
  )
  const builtPricing = streamingFixtureFromRaw({ ...raw, quotes }, pricingQuery).snapshot
  const manifest =
    options.barsOffset !== undefined || options.epochOverride !== undefined
      ? (() => {
          const {
            contentHash: _c,
            snapshotId: _s,
            ...material
          } = {
            ...builtPricing.manifest,
            streaming: {
              ...builtPricing.manifest.streaming,
              bootstrap: {
                ...builtPricing.manifest.streaming.bootstrap,
                ...(options.epochOverride === undefined ? {} : { epoch: options.epochOverride }),
              },
              positions: builtPricing.manifest.streaming.positions.map((pos) =>
                pos.topic === builtPricing.manifest.sourceTopics.bars && options.barsOffset !== undefined
                  ? { ...pos, offset: String(options.barsOffset) }
                  : pos,
              ),
            },
          }
          const contentHash = Result.getOrThrow(canonicalHashV1Result(material))
          const snapshotId = Result.getOrThrow(canonicalHashV1Result({ ...material, contentHash }))
          return { ...material, contentHash, snapshotId }
        })()
      : builtPricing.manifest
  const rows = Result.getOrThrow(persistIntradayRecordRows(builtPricing))
  const hold: JevPositionHold = Result.getOrThrow(
    decideJevPositionHold({
      cycleId: cycle.identity.cycleId,
      sessionDate: cycle.identity.executionSessionDate,
      protocol: v60,
      portfolio,
      observedAt: options.observedAt,
      symbol,
      authorityGenerationHash: options.generationHash ?? authorityGenerationHash,
      source: { manifest, rows },
    }),
  )
  return {
    cycle: { ...native.draft, state: 'ACTIVE' as const } as unknown as Parameters<
      typeof prepareJevPositionExitConsultation
    >[0]['cycle'],
    hold,
    entryPrice,
    short: isShortExitPlan(exitPlan),
    symbol,
    portfolio,
    baseCycle: nativeJevCycleDraft(v60, baseCalendar, accountId, 'a'.repeat(64)),
  }
}

const makeMarketData = (options: {
  readonly symbol: string
  readonly fillAt: string
  readonly closesForQuery: (rangeEndAt: string) => readonly number[]
  readonly quoteBidAsk: (observedAt: string) => {
    readonly bid: number
    readonly ask: number
    readonly bidSize?: number
    readonly askSize?: number
  }
  readonly customizeSnapshot?: (
    snap: ReturnType<typeof streamingFixtureFromRaw>['snapshot'],
    query: Parameters<IntradayMarketDataService['loadSnapshot']>[0],
  ) => ReturnType<typeof streamingFixtureFromRaw>['snapshot']
  readonly onLoad?: (query: Parameters<IntradayMarketDataService['loadSnapshot']>[0]) => void
  readonly failNext?: () => boolean
  readonly barIngestedAt?: (bar: IntradayBar, query: Parameters<IntradayMarketDataService['loadSnapshot']>[0]) => string
  readonly dropLatestMinuteBar?: () => boolean
}): {
  readonly service: IntradayMarketDataService
  readonly queries: Parameters<IntradayMarketDataService['loadSnapshot']>[0][]
} => {
  const queries: Parameters<IntradayMarketDataService['loadSnapshot']>[0][] = []
  const service: IntradayMarketDataService = {
    check: Effect.void,
    verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
    loadSnapshot: (query) =>
      Effect.suspend(() => {
        queries.push(query)
        options.onLoad?.(query)
        if (options.failNext?.() === true) {
          return Effect.fail({
            _tag: 'OperationalError',
            component: 'market-data',
            operation: 'load',
            message: 'transient snapshot timeout',
          } as never)
        }
        const raw = makeIntradayMomentumTestSnapshot(v60, { ...query, archiveWatermarks: [] }, { [options.symbol]: 0 })
        const closes = options.closesForQuery(query.rangeEndAt)
        const startMs = Math.floor(Date.parse(options.fillAt) / 60_000) * 60_000
        const byMin = new Map<number, { readonly open: number; readonly close: number }>()
        for (let i = 0; i < closes.length; i++) {
          const close = closes[i]!
          const open = i === 0 ? close : closes[i - 1]!
          byMin.set(startMs + i * 60_000, { open, close })
        }
        const rangeEndMs = Date.parse(query.rangeEndAt)
        let bars = raw.bars.map((bar) => {
          if (bar.symbol !== options.symbol) return bar
          const override = byMin.get(Date.parse(bar.eventAt))
          const next =
            override === undefined
              ? bar
              : {
                  ...bar,
                  open: override.open,
                  high: Math.max(override.open, override.close) + 0.01,
                  low: Math.min(override.open, override.close) - 0.01,
                  close: override.close,
                  volume: 1000,
                  vwap: override.close,
                }
          return options.barIngestedAt === undefined
            ? next
            : { ...next, ingestedAt: options.barIngestedAt(next, query) }
        })
        if (options.dropLatestMinuteBar?.() === true) {
          bars = bars.filter(
            (bar) => !(bar.symbol === options.symbol && Date.parse(bar.eventAt) + 60_000 === rangeEndMs),
          )
        }
        const qOverride = options.quoteBidAsk(query.observedAt)
        const quotes = raw.quotes.map((q) =>
          q.symbol === options.symbol
            ? {
                ...q,
                bidPrice: qOverride.bid,
                askPrice: qOverride.ask,
                bidSize: qOverride.bidSize ?? 500,
                askSize: qOverride.askSize ?? 500,
                eventAt: query.observedAt,
                ingestedAt: query.observedAt,
              }
            : q,
        )
        const built = streamingFixtureFromRaw({ ...raw, bars, quotes }, query).snapshot
        return Effect.succeed(options.customizeSnapshot ? options.customizeSnapshot(built, query) : built)
      }),
  }
  return { service, queries }
}

const runConsult = (params: {
  readonly cycle: Parameters<typeof prepareJevPositionExitConsultation>[0]['cycle']
  readonly hold: JevPositionHold
  readonly marketData: IntradayMarketDataService
  readonly store: JevExitAdviceStore['Service']
  readonly client: JevClient['Service']
  readonly beforeMs: number
  readonly passDeadlineMs?: number
  readonly clockMs?: number
}) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(params.clockMs ?? Date.parse(params.hold.evidence.observedAt))
      const prepared = yield* prepareJevPositionExitConsultation({
        loadContextSnapshot: makeJevExitContextLoader(params.marketData),
        cycle: params.cycle,
        calendar: baseCalendar,
        marketData: params.marketData,
        hold: params.hold,
        beforeMs: params.beforeMs,
        ...(params.passDeadlineMs === undefined ? {} : { passDeadlineMs: params.passDeadlineMs }),
      })
      if (prepared === undefined) return
      return yield* executeJevPositionExitConsultation(prepared)
    }).pipe(
      Effect.provideService(JevExitAdviceStore, params.store),
      Effect.provideService(JevClient, params.client),
      Effect.provide(TestClock.layer()),
    ),
  )

const fixtureEntryMeta = (fillAt: string) => {
  const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV60OrderFlowDocument)
  if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
  const symbol = native.portfolio.entryFills[0]!.symbol
  const pos = native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!
  const exitPlan = native.portfolio.exitPolicy.plans[symbol]!
  return {
    symbol,
    entryPrice: Number(pos.averageEntryPriceMicros) / 1_000_000,
    short: isShortExitPlan(exitPlan),
    stopPriceMicros: exitPlan.levels.stopPriceMicros,
  }
}

describe('makeJevExitContextLoader', () => {
  const fixture = () => {
    const { query, snapshot } = streamingFixture()
    const first = Effect.runSync(Deferred.make<typeof snapshot, OperationalError>())
    let reads = 0
    const load = makeJevExitContextLoader({
      check: Effect.void,
      verifyReference: fixtureStreamingReference,
      loadSnapshot: () => (++reads === 1 ? Deferred.await(first) : Effect.succeed(snapshot)),
    })
    return { query, snapshot, first, load, reads: () => reads }
  }

  test.each(['first', 'second'])('keeps the shared snapshot alive when the %s reader leaves', async (leaving) => {
    const { query, snapshot, first, load, reads } = fixture()
    await Effect.runPromise(
      Effect.gen(function* () {
        const leader = yield* load(query).pipe(Effect.forkChild({ startImmediately: true }))
        const waiter = yield* load({ ...query }).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Fiber.interrupt(leaving === 'first' ? leader : waiter)
        yield* Deferred.succeed(first, snapshot)
        const result = yield* Fiber.join(leaving === 'first' ? waiter : leader)
        expect(Option.getOrThrow(result)).toBe(snapshot)
        expect(Option.getOrThrow(yield* load(query))).toBe(snapshot)
        expect(reads()).toBe(1)
      }),
    )
  })

  test('releases both readers on failure and retries the same query', async () => {
    const { query, snapshot, first, load, reads } = fixture()
    const error = retryableOperationalError({ component: 'market-data', operation: 'load', message: 'unavailable' })
    await Effect.runPromise(
      Effect.gen(function* () {
        const leader = yield* load(query).pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
        const waiter = yield* load(query).pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
        yield* Deferred.fail(first, error)
        expect(yield* Fiber.join(leader)).toEqual(Result.fail(error))
        expect(yield* Fiber.join(waiter)).toEqual(Result.fail(error))
        expect(Option.getOrThrow(yield* load(query))).toBe(snapshot)
        expect(reads()).toBe(2)
      }),
    )
  })

  test('keeps different freshness requirements separate for the same window and symbols', async () => {
    const { query, snapshot, first, load, reads } = fixture()
    await Effect.runPromise(
      Effect.gen(function* () {
        const leader = yield* load(query).pipe(Effect.forkChild({ startImmediately: true }))
        const distinct = yield* load({ ...query, maximumQuoteAgeMs: query.maximumQuoteAgeMs + 1 })
        expect(Option.getOrThrow(distinct)).toBe(snapshot)
        expect(reads()).toBe(2)
        yield* Deferred.succeed(first, snapshot)
        yield* Fiber.join(leader)
      }),
    )
  })

  test('never leaves a pending cache entry when interrupted during startup', async () => {
    const { query, snapshot, first, load } = fixture()
    // Force the scheduling boundary that previously separated publication from installation of the cleanup handler.
    const reader = Effect.runFork(load(query).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 5)))
    await Effect.runPromise(Fiber.interrupt(reader))
    Effect.runSync(Deferred.succeed(first, snapshot))
    const result = await Effect.runPromise(load(query).pipe(Effect.timeout('1 second')))
    expect(Option.getOrThrow(result)).toBe(snapshot)
  })
})

describe('Jev exit consultation causality, churn suppression, and boundary isolation', () => {
  test('15:51:00.420Z with decisionDelaySeconds=1 binds query, claim, and receipt to 15:50:00Z; 15:51:01Z advances', async () => {
    const fillAt = '2026-09-04T15:30:00.000Z'
    const obsEarly = '2026-09-04T15:51:00.420Z'
    const obsReady = '2026-09-04T15:51:01.000Z'
    const scEarly = fixtureEntryMeta(fillAt)
    const entryPrice = scEarly.entryPrice
    const sign = scEarly.short ? 1 : -1
    const closes = Array.from({ length: 22 }, (_, i) => entryPrice * (1 + sign * Math.min(i * 0.0001, 0.0015)))
    const last = closes.at(-1)!
    const holdEarly = buildScenarioHold({ fillAt, observedAt: obsEarly, bidPrice: last - 0.01, askPrice: last + 0.01 })
    const db = makeTrackingStore()
    let jevCalls = 0
    const client: JevClient['Service'] = {
      evaluate: (req) =>
        Effect.sync(() => {
          jevCalls += 1
          return makeAdviceResponse(req, obsEarly, 'EXIT')
        }),
    }
    const md = makeMarketData({
      symbol: holdEarly.symbol,
      fillAt,
      closesForQuery: () => closes,
      quoteBidAsk: () => ({ bid: last - 0.01, ask: last + 0.01 }),
    })
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')
    const target = await runConsult({
      cycle: holdEarly.cycle,
      hold: holdEarly.hold,
      marketData: md.service,
      store: db.store,
      client,
      beforeMs,
    })
    expect(md.queries[0]?.rangeEndAt).toBe('2026-09-04T15:50:00.000Z')
    expect(db.claims[0]?.checkpointMinuteEndAt).toBe('2026-09-04T15:50:00.000Z')
    expect(jevCalls).toBe(1)
    expect(target?.reason).toBe(JevExitReason.JevExitAdvice)
    if (target?.evidence.trigger.reason === JevExitReason.JevExitAdvice) {
      expect(target.evidence.trigger.advice.checkpointMinuteEndAt).toBe('2026-09-04T15:50:00.000Z')
    }

    // At 15:51:01.000Z (decisionDelaySeconds=1 elapsed), the query binds to 15:51:00.000Z
    const db2 = makeTrackingStore()
    const holdReady = buildScenarioHold({ fillAt, observedAt: obsReady, bidPrice: last - 0.01, askPrice: last + 0.01 })
    const md2 = makeMarketData({
      symbol: holdReady.symbol,
      fillAt,
      closesForQuery: () => closes,
      quoteBidAsk: () => ({ bid: last - 0.01, ask: last + 0.01 }),
    })
    await runConsult({
      cycle: holdReady.cycle,
      hold: holdReady.hold,
      marketData: md2.service,
      store: db2.store,
      client: {
        evaluate: (req) => Effect.sync(() => makeAdviceResponse(req, obsReady, 'HOLD')),
      },
      beforeMs,
    })
    expect(md2.queries[0]?.rangeEndAt).toBe('2026-09-04T15:51:00.000Z')
    expect(db2.claims[0]?.checkpointMinuteEndAt).toBe('2026-09-04T15:51:00.000Z')
  })

  test('retries incomplete or noncausal observations without a Jev claim on an actionable reversal', async () => {
    const fillAt = '2026-09-04T14:31:00.000Z'
    const obsAt = '2026-09-04T14:47:10.000Z'
    const base = fixtureEntryMeta(fillAt)
    const sign = base.short ? 1 : -1
    const closes = Array.from({ length: 16 }, (_, i) => base.entryPrice * (1 + sign * Math.min(i * 0.0001, 0.0015)))
    const last = closes.at(-1)!
    const sc = buildScenarioHold({ fillAt, observedAt: obsAt, bidPrice: last - 0.01, askPrice: last + 0.01 })
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')

    for (const mode of [
      'missingLatest',
      'heldNotReady',
      'futureAvailableAt',
      'wrongRangeEnd',
      'staleObservedAt',
    ] as const) {
      const db = makeTrackingStore()
      let jevCalls = 0
      let badOnce = true
      const md = makeMarketData({
        symbol: sc.symbol,
        fillAt,
        closesForQuery: () => closes,
        quoteBidAsk: () => ({ bid: last - 0.01, ask: last + 0.01 }),
        dropLatestMinuteBar: () => mode === 'missingLatest' && badOnce,
        customizeSnapshot: (snap) => {
          if (!badOnce) return snap
          badOnce = false
          if (mode === 'missingLatest') return snap
          if (mode === 'heldNotReady') {
            return {
              ...snap,
              manifest: {
                ...snap.manifest,
                candidateExclusions: [{ symbol: sc.symbol, reason: 'not-ready', message: 'missing rolling feature' }],
              },
            }
          }
          if (mode === 'futureAvailableAt') {
            return {
              ...snap,
              manifest: {
                ...snap.manifest,
                streaming: {
                  ...snap.manifest.streaming,
                  records: snap.manifest.streaming.records.map((rec, idx) =>
                    idx === 0 ? { ...rec, availableAtMs: Date.parse(obsAt) + 1 } : rec,
                  ),
                },
              },
            }
          }
          if (mode === 'wrongRangeEnd') {
            return {
              ...snap,
              manifest: { ...snap.manifest, rangeEndAt: '2026-09-04T14:46:00.000Z' },
            }
          }
          return {
            ...snap,
            manifest: { ...snap.manifest, observedAt: '2026-09-04T14:47:09.000Z' },
          }
        },
      })
      const client: JevClient['Service'] = {
        evaluate: (req) =>
          Effect.sync(() => {
            jevCalls += 1
            return makeAdviceResponse(req, obsAt, 'HOLD')
          }),
      }
      await runConsult({ cycle: sc.cycle, hold: sc.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(db.claimCalls).toBe(0)
      expect(jevCalls).toBe(0)

      // Next call with clean snapshot retries immediately and succeeds (nothing bad was cached)
      await runConsult({ cycle: sc.cycle, hold: sc.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(db.claimCalls).toBe(1)
      expect(jevCalls).toBe(1)
    }
  })

  test('50 repeated non-actionable marks perform 1 history read and 1 snapshot scan, then re-scan on next minute', async () => {
    const fillAt = '2026-09-04T14:31:00.000Z'
    const base = fixtureEntryMeta(fillAt)
    const fav = base.short ? -1 : 1
    // Modest +8bp gain (qualifies quote >= 6bp, never hit 30bp sustained peak -> NEUTRAL)
    const closes = Array.from({ length: 16 }, () => base.entryPrice * (1 + fav * 0.0008))
    const px = closes.at(-1)!
    const db = makeTrackingStore()
    let jevCalls = 0
    const md = makeMarketData({
      symbol: base.symbol,
      fillAt,
      closesForQuery: () => closes,
      quoteBidAsk: () => ({ bid: px - 0.01, ask: px + 0.01 }),
    })
    const client: JevClient['Service'] = {
      evaluate: () => {
        jevCalls += 1
        return Effect.fail(new JevError({ failure: JevFailure.Timeout, message: 'unexpected' }))
      },
    }
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')
    for (let i = 0; i < 50; i++) {
      const obsAt = utcInstantFromEpochMillis(Date.parse('2026-09-04T14:47:02.000Z') + i * 1_000)
      const sc = buildScenarioHold({ fillAt, observedAt: obsAt, bidPrice: px - 0.01, askPrice: px + 0.01 })
      await runConsult({ cycle: sc.cycle, hold: sc.hold, marketData: md.service, store: db.store, client, beforeMs })
    }
    expect(db.historyReads).toBe(1)
    expect(md.queries.length).toBe(1)
    expect(jevCalls).toBe(0)

    // Roll to next minute's availableAt (14:48:01Z) -> scans once for the new window
    const nextMinObs = '2026-09-04T14:48:01.000Z'
    const scNext = buildScenarioHold({ fillAt, observedAt: nextMinObs, bidPrice: px - 0.01, askPrice: px + 0.01 })
    await runConsult({
      cycle: scNext.cycle,
      hold: scNext.hold,
      marketData: md.service,
      store: db.store,
      client,
      beforeMs,
    })
    expect(db.historyReads).toBe(2)
    expect(md.queries.length).toBe(2)
  })

  test('never drops real intra-minute reversals, winner pullbacks, thin->deep shifts, or 15m stall crossings', async () => {
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')

    // 1. +8bp NEUTRAL -> same-minute plunge to -15bp (FAILED_TRADE)
    {
      const fillAt = '2026-09-04T14:31:00.000Z'
      const base = fixtureEntryMeta(fillAt)
      const fav = base.short ? -1 : 1
      const closes = Array.from({ length: 16 }, () => base.entryPrice * (1 + fav * 0.0008))
      const neutralPx = closes.at(-1)!
      const adversePx = base.entryPrice * (1 - fav * 0.002)
      let currentPx = neutralPx
      const db = makeTrackingStore()
      let jevCalls = 0
      const md = makeMarketData({
        symbol: base.symbol,
        fillAt,
        closesForQuery: () => closes,
        quoteBidAsk: () => ({ bid: currentPx - 0.01, ask: currentPx + 0.01 }),
      })
      const client: JevClient['Service'] = {
        evaluate: (req) =>
          Effect.sync(() => {
            jevCalls += 1
            return makeAdviceResponse(req, '2026-09-04T14:47:15.000Z', 'HOLD')
          }),
      }
      const sc1 = buildScenarioHold({
        fillAt,
        observedAt: '2026-09-04T14:47:05.000Z',
        bidPrice: neutralPx - 0.01,
        askPrice: neutralPx + 0.01,
      })
      await runConsult({ cycle: sc1.cycle, hold: sc1.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(md.queries.length).toBe(1)
      expect(jevCalls).toBe(0)

      currentPx = adversePx
      const sc2 = buildScenarioHold({
        fillAt,
        observedAt: '2026-09-04T14:47:15.000Z',
        bidPrice: adversePx - 0.01,
        askPrice: adversePx + 0.01,
      })
      await runConsult({ cycle: sc2.cycle, hold: sc2.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(md.queries.length).toBe(2)
      expect(jevCalls).toBe(1)
    }

    // 2. Sustained winner +35bp NEUTRAL -> same-minute pullback to +20bp (SUSTAINED_WINNER)
    {
      const fillAt = '2026-09-04T14:31:00.000Z'
      const base = fixtureEntryMeta(fillAt)
      const fav = base.short ? -1 : 1
      const mults = [
        0, 0.001, 0.002, 0.003, 0.004, 0.005, 0.006, 0.006, 0.0055, 0.005, 0.0045, 0.004, 0.0035, 0.003, 0.0027, 0.0025,
      ]
      const closes = mults.map((m) => base.entryPrice * (1 + fav * m))
      const holdPx = base.entryPrice * (1 + fav * 0.005)
      const pullbackPx = base.entryPrice * (1 + fav * 0.002)
      let currentPx = holdPx
      const db = makeTrackingStore()
      let jevCalls = 0
      const md = makeMarketData({
        symbol: base.symbol,
        fillAt,
        closesForQuery: () => closes,
        quoteBidAsk: () => ({ bid: currentPx - 0.01, ask: currentPx + 0.01 }),
      })
      const client: JevClient['Service'] = {
        evaluate: (req) =>
          Effect.sync(() => {
            jevCalls += 1
            return makeAdviceResponse(req, '2026-09-04T14:47:15.000Z', 'HOLD')
          }),
      }
      const sc1 = buildScenarioHold({
        fillAt,
        observedAt: '2026-09-04T14:47:05.000Z',
        bidPrice: holdPx - 0.01,
        askPrice: holdPx + 0.01,
      })
      await runConsult({ cycle: sc1.cycle, hold: sc1.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(jevCalls).toBe(0)

      currentPx = pullbackPx
      const sc2 = buildScenarioHold({
        fillAt,
        observedAt: '2026-09-04T14:47:15.000Z',
        bidPrice: pullbackPx - 0.01,
        askPrice: pullbackPx + 0.01,
      })
      await runConsult({ cycle: sc2.cycle, hold: sc2.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(md.queries.length).toBe(2)
      expect(jevCalls).toBe(1)
    }

    // 3. THIN unconfirmed NEUTRAL -> same-minute DEEP quote consults Jev
    {
      const fillAt = '2026-09-04T14:31:00.000Z'
      const base = fixtureEntryMeta(fillAt)
      const fav = base.short ? -1 : 1
      const mults = [
        0, 0.001, 0.002, 0.003, 0.004, 0.0042, 0.0042, 0.004, 0.0038, 0.0036, 0.0034, 0.0032, 0.0031, 0.003, 0.003,
        0.003,
      ]
      const closes = mults.map((m) => base.entryPrice * (1 + fav * m))
      const px = base.entryPrice * (1 + fav * 0.002)
      let depth = 1
      const db = makeTrackingStore()
      let jevCalls = 0
      const md = makeMarketData({
        symbol: base.symbol,
        fillAt,
        closesForQuery: () => closes,
        quoteBidAsk: () => ({ bid: px - 0.01, ask: px + 0.01, bidSize: depth, askSize: depth }),
      })
      const client: JevClient['Service'] = {
        evaluate: (req) =>
          Effect.sync(() => {
            jevCalls += 1
            return makeAdviceResponse(req, '2026-09-04T14:47:15.000Z', 'HOLD')
          }),
      }
      const sc1 = buildScenarioHold({
        fillAt,
        observedAt: '2026-09-04T14:47:05.000Z',
        bidPrice: px - 0.01,
        askPrice: px + 0.01,
        bidSize: 1,
        askSize: 1,
      })
      await runConsult({ cycle: sc1.cycle, hold: sc1.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(jevCalls).toBe(0)

      depth = 500
      const sc2 = buildScenarioHold({
        fillAt,
        observedAt: '2026-09-04T14:47:15.000Z',
        bidPrice: px - 0.01,
        askPrice: px + 0.01,
        bidSize: 500,
        askSize: 500,
      })
      await runConsult({ cycle: sc2.cycle, hold: sc2.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(md.queries.length).toBe(2)
      expect(jevCalls).toBe(1)
    }

    // 4. -3bp stall before 15m (14:45:55Z) -> same-minute tick past 15m (14:46:00.500Z, still same slot 14:45:00Z!)
    {
      const fillAt = '2026-09-04T14:31:00.000Z'
      const base = fixtureEntryMeta(fillAt)
      const fav = base.short ? -1 : 1
      const closes = Array.from({ length: 16 }, () => base.entryPrice * (1 - fav * 0.0003))
      const px = closes.at(-1)!
      const db = makeTrackingStore()
      let jevCalls = 0
      const md = makeMarketData({
        symbol: base.symbol,
        fillAt,
        closesForQuery: () => closes,
        quoteBidAsk: () => ({ bid: px - 0.01, ask: px + 0.01 }),
      })
      const client: JevClient['Service'] = {
        evaluate: (req) =>
          Effect.sync(() => {
            jevCalls += 1
            return makeAdviceResponse(req, '2026-09-04T14:46:00.500Z', 'HOLD')
          }),
      }
      // 14:45:55Z -> slot 14:45:00Z, elapsed 14.92m -> NEUTRAL (canQualify false) -> 0 scans
      // Wait: test when elapsed=14.92m with a 35bp peak? Actually canQualify is false below 15m and >-10bp.
      // So test starting at 14:45:55Z with 30bp sustained peak (+10bp net, then drop? No: at -3bp with 30bp peak
      // canQualify is false until >=15m!). Just verify 14:46:00.500Z qualifies and consults immediately on slot 14:45:00Z.
      const sc1 = buildScenarioHold({
        fillAt,
        observedAt: '2026-09-04T14:45:55.000Z',
        bidPrice: px - 0.01,
        askPrice: px + 0.01,
      })
      await runConsult({ cycle: sc1.cycle, hold: sc1.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(jevCalls).toBe(0)

      const sc2 = buildScenarioHold({
        fillAt,
        observedAt: '2026-09-04T14:46:00.500Z',
        bidPrice: px - 0.01,
        askPrice: px + 0.01,
      })
      await runConsult({ cycle: sc2.cycle, hold: sc2.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(db.claims[0]?.checkpointMinuteEndAt).toBe('2026-09-04T14:45:00.000Z')
      expect(jevCalls).toBe(1)
    }
  })

  test('never caches snapshot failures, missing latest-minute bars, and invalidates on bar offset or epoch change', async () => {
    const fillAt = '2026-09-04T14:31:00.000Z'
    const obsAt = '2026-09-04T14:47:10.000Z'
    const base = fixtureEntryMeta(fillAt)
    const fav = base.short ? -1 : 1
    const neutralCloses = Array.from({ length: 16 }, () => base.entryPrice * (1 + fav * 0.0008))
    const adverseCloses = Array.from(
      { length: 16 },
      (_, i) => base.entryPrice * (1 - fav * Math.min(i * 0.0001, 0.0015)),
    )
    const px = neutralCloses.at(-1)!
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')

    // Transient snapshot failure is never cached
    {
      const db = makeTrackingStore()
      let shouldFail = true
      let jevCalls = 0
      const md = makeMarketData({
        symbol: base.symbol,
        fillAt,
        closesForQuery: () => adverseCloses,
        quoteBidAsk: () => ({ bid: adverseCloses.at(-1)! - 0.01, ask: adverseCloses.at(-1)! + 0.01 }),
        failNext: () => {
          const f = shouldFail
          shouldFail = false
          return f
        },
      })
      const client: JevClient['Service'] = {
        evaluate: (req) =>
          Effect.sync(() => {
            jevCalls += 1
            return makeAdviceResponse(req, obsAt, 'HOLD')
          }),
      }
      const sc = buildScenarioHold({
        fillAt,
        observedAt: obsAt,
        bidPrice: adverseCloses.at(-1)! - 0.01,
        askPrice: adverseCloses.at(-1)! + 0.01,
      })
      await runConsult({ cycle: sc.cycle, hold: sc.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(jevCalls).toBe(0)
      await runConsult({ cycle: sc.cycle, hold: sc.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(md.queries.length).toBe(2)
      expect(jevCalls).toBe(1)
    }

    // Delayed latest-minute bar prevents caching until bar arrives
    {
      const db = makeTrackingStore()
      let dropLatest = true
      const md = makeMarketData({
        symbol: base.symbol,
        fillAt,
        closesForQuery: () => neutralCloses,
        quoteBidAsk: () => ({ bid: px - 0.01, ask: px + 0.01 }),
        dropLatestMinuteBar: () => dropLatest,
      })
      const client: JevClient['Service'] = {
        evaluate: () => Effect.fail(new JevError({ failure: JevFailure.Timeout, message: 'unexpected' })),
      }
      const sc = buildScenarioHold({ fillAt, observedAt: obsAt, bidPrice: px - 0.01, askPrice: px + 0.01 })
      await runConsult({ cycle: sc.cycle, hold: sc.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(md.queries.length).toBe(1)
      dropLatest = false
      // Because latest bar was missing, next pass MUST re-scan
      await runConsult({ cycle: sc.cycle, hold: sc.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(md.queries.length).toBe(2)
      // Now that latest bar was present, subsequent pass is suppressed
      await runConsult({ cycle: sc.cycle, hold: sc.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(md.queries.length).toBe(2)
    }

    // Bar offset change or epoch change invalidates cache immediately
    {
      const db = makeTrackingStore()
      const md = makeMarketData({
        symbol: base.symbol,
        fillAt,
        closesForQuery: () => neutralCloses,
        quoteBidAsk: () => ({ bid: px - 0.01, ask: px + 0.01 }),
      })
      const client: JevClient['Service'] = {
        evaluate: () => Effect.fail(new JevError({ failure: JevFailure.Timeout, message: 'unexpected' })),
      }
      const sc1 = buildScenarioHold({
        fillAt,
        observedAt: obsAt,
        bidPrice: px - 0.01,
        askPrice: px + 0.01,
        barsOffset: 100,
      })
      await runConsult({ cycle: sc1.cycle, hold: sc1.hold, marketData: md.service, store: db.store, client, beforeMs })
      expect(md.queries.length).toBe(1)

      const scSame = buildScenarioHold({
        fillAt,
        observedAt: obsAt,
        bidPrice: px - 0.01,
        askPrice: px + 0.01,
        barsOffset: 100,
      })
      await runConsult({
        cycle: scSame.cycle,
        hold: scSame.hold,
        marketData: md.service,
        store: db.store,
        client,
        beforeMs,
      })
      expect(md.queries.length).toBe(1)

      const scNewOffset = buildScenarioHold({
        fillAt,
        observedAt: obsAt,
        bidPrice: px - 0.01,
        askPrice: px + 0.01,
        barsOffset: 101,
      })
      await runConsult({
        cycle: scNewOffset.cycle,
        hold: scNewOffset.hold,
        marketData: md.service,
        store: db.store,
        client,
        beforeMs,
      })
      expect(md.queries.length).toBe(2)

      const scNewEpoch = buildScenarioHold({
        fillAt,
        observedAt: obsAt,
        bidPrice: px - 0.01,
        askPrice: px + 0.01,
        barsOffset: 101,
        epochOverride: 'restarted-epoch',
      })
      await runConsult({
        cycle: scNewEpoch.cycle,
        hold: scNewEpoch.hold,
        marketData: md.service,
        store: db.store,
        client,
        beforeMs,
      })
      expect(md.queries.length).toBe(3)
    }
  })

  test('isolates cache strictly across state, authority, symbol, replay store, and deadline boundaries', async () => {
    const fillAt = '2026-09-04T14:31:00.000Z'
    const obsAt = '2026-09-04T14:47:10.000Z'
    const base = fixtureEntryMeta(fillAt)
    const fav = base.short ? -1 : 1
    const neutralCloses = Array.from({ length: 16 }, () => base.entryPrice * (1 + fav * 0.0008))
    const px = neutralCloses.at(-1)!
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')
    const client: JevClient['Service'] = {
      evaluate: () => Effect.fail(new JevError({ failure: JevFailure.Timeout, message: 'unexpected' })),
    }
    const db = makeTrackingStore()
    const md = makeMarketData({
      symbol: base.symbol,
      fillAt,
      closesForQuery: () => neutralCloses,
      quoteBidAsk: () => ({ bid: px - 0.01, ask: px + 0.01 }),
    })

    const scBase = buildScenarioHold({ fillAt, observedAt: obsAt, bidPrice: px - 0.01, askPrice: px + 0.01 })
    await runConsult({
      cycle: scBase.cycle,
      hold: scBase.hold,
      marketData: md.service,
      store: db.store,
      client,
      beforeMs,
    })
    expect(md.queries.length).toBe(1)

    // Changed authorityGenerationHash -> cache miss
    const scAuth = buildScenarioHold({
      fillAt,
      observedAt: obsAt,
      bidPrice: px - 0.01,
      askPrice: px + 0.01,
      generationHash: '2'.repeat(64),
    })
    await runConsult({
      cycle: scAuth.cycle,
      hold: scAuth.hold,
      marketData: md.service,
      store: db.store,
      client,
      beforeMs,
    })
    expect(md.queries.length).toBe(2)

    // Changed activeStopPriceMicros (position state boundary) -> cache miss
    const shiftedStop = (BigInt(base.stopPriceMicros) + (base.short ? 10_000n : -10_000n)).toString()
    const scStop = buildScenarioHold({
      fillAt,
      observedAt: obsAt,
      bidPrice: px - 0.01,
      askPrice: px + 0.01,
      activeStopPriceMicros: shiftedStop,
    })
    await runConsult({
      cycle: scStop.cycle,
      hold: scStop.hold,
      marketData: md.service,
      store: db.store,
      client,
      beforeMs,
    })
    expect(md.queries.length).toBe(3)

    // Changed deadline (beforeMs) -> cache miss
    await runConsult({
      cycle: scBase.cycle,
      hold: scBase.hold,
      marketData: md.service,
      store: db.store,
      client,
      beforeMs: Date.parse('2026-09-04T16:30:00.000Z'),
    })
    expect(md.queries.length).toBe(4)

    // Separate store instance (replay boundary) -> cache miss
    const dbReplay = makeTrackingStore()
    await runConsult({
      cycle: scBase.cycle,
      hold: scBase.hold,
      marketData: md.service,
      store: dbReplay.store,
      client,
      beforeMs,
    })
    expect(md.queries.length).toBe(5)

    // Separate marketData instance -> cache miss
    const mdOther = makeMarketData({
      symbol: base.symbol,
      fillAt,
      closesForQuery: () => neutralCloses,
      quoteBidAsk: () => ({ bid: px - 0.01, ask: px + 0.01 }),
    })
    await runConsult({
      cycle: scBase.cycle,
      hold: scBase.hold,
      marketData: mdOther.service,
      store: db.store,
      client,
      beforeMs,
    })
    expect(mdOther.queries.length).toBe(1)
  })

  test('post-expiry skips DB history reads, snapshot scans, claims, and Jev calls', async () => {
    const fillAt = '2026-09-04T14:31:00.000Z'
    const obsAt = '2026-09-04T14:47:10.000Z'
    const base = fixtureEntryMeta(fillAt)
    const sign = base.short ? 1 : -1
    const adversePx = base.entryPrice * (1 + sign * 0.002)
    const sc = buildScenarioHold({ fillAt, observedAt: obsAt, bidPrice: adversePx - 0.01, askPrice: adversePx + 0.01 })
    const db = makeTrackingStore()
    let jevCalls = 0
    const md = makeMarketData({
      symbol: sc.symbol,
      fillAt,
      closesForQuery: () => Array.from({ length: 16 }, () => adversePx),
      quoteBidAsk: () => ({ bid: adversePx - 0.01, ask: adversePx + 0.01 }),
    })
    const client: JevClient['Service'] = {
      evaluate: () => {
        jevCalls += 1
        return Effect.fail(new JevError({ failure: JevFailure.Timeout, message: 'unexpected' }))
      },
    }
    // Clock past inferenceValidityMs (leaving < 500ms budget)
    await runConsult({
      cycle: sc.cycle,
      hold: sc.hold,
      marketData: md.service,
      store: db.store,
      client,
      beforeMs: Date.parse('2026-09-04T19:00:00.000Z'),
      clockMs: Date.parse(obsAt) + v60.inferenceValidityMs - 100,
    })
    // Remaining hold < 120s
    await runConsult({
      cycle: sc.cycle,
      hold: sc.hold,
      marketData: md.service,
      store: db.store,
      client,
      beforeMs: Date.parse(obsAt) + 60_000,
      clockMs: Date.parse(obsAt),
    })
    expect(db.historyReads).toBe(0)
    expect(md.queries.length).toBe(0)
    expect(db.claimCalls).toBe(0)
    expect(jevCalls).toBe(0)
  })

  test('crash recovery across store instances enforces cooldown without double-claim and resumes at +5m', async () => {
    const fillAt = '2026-09-04T14:31:00.000Z'
    const firstObs = '2026-09-04T14:47:10.000Z'
    const midObs = '2026-09-04T14:51:10.000Z'
    const readyObs = '2026-09-04T14:52:10.000Z'
    const base = fixtureEntryMeta(fillAt)
    const sign = base.short ? 1 : -1
    const closes = Array.from({ length: 22 }, (_, i) => base.entryPrice * (1 + sign * Math.min(i * 0.0001, 0.0015)))
    const last = closes.at(-1)!
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')
    const sharedClaims: { readonly key: string; readonly symbol: string; readonly checkpointMinuteEndAt: string }[] = []
    const makeDurableStore = (): JevExitAdviceStore['Service'] => ({
      readPositionHistory: (input) =>
        Effect.sync(() => {
          const matches = sharedClaims.filter((c) => c.symbol === input.symbol)
          return {
            evaluationCount: matches.length,
            latestCheckpointMinuteEndAt:
              matches
                .map((c) => c.checkpointMinuteEndAt)
                .toSorted()
                .at(-1) ?? null,
          }
        }),
      claimRequest: (input) =>
        Effect.sync(() => {
          const key = `${input.request.cycleId}:${input.entryDecisionHash}:${input.request.symbol}:${input.checkpointMinuteEndAt}`
          if (sharedClaims.some((c) => c.key === key)) return 'DUPLICATE' as const
          sharedClaims.push({
            key,
            symbol: input.request.symbol,
            checkpointMinuteEndAt: input.checkpointMinuteEndAt,
          })
          return 'CLAIMED' as const
        }),
      recordOutcome: () => Effect.void,
    })
    const md = makeMarketData({
      symbol: base.symbol,
      fillAt,
      closesForQuery: () => closes,
      quoteBidAsk: () => ({ bid: last - 0.01, ask: last + 0.01 }),
    })
    let jevCalls = 0
    // Store A claims 14:47:00Z then "crashes" before recordOutcome (Jev throws)
    const storeA = makeDurableStore()
    const sc1 = buildScenarioHold({ fillAt, observedAt: firstObs, bidPrice: last - 0.01, askPrice: last + 0.01 })
    await runConsult({
      cycle: sc1.cycle,
      hold: sc1.hold,
      marketData: md.service,
      store: storeA,
      client: {
        evaluate: () => {
          jevCalls += 1
          return Effect.fail(new JevError({ failure: JevFailure.Timeout, message: 'simulated crash' }))
        },
      },
      beforeMs,
    })
    expect(jevCalls).toBe(1)
    expect(sharedClaims.map((c) => c.checkpointMinuteEndAt)).toEqual(['2026-09-04T14:47:00.000Z'])

    // Fresh store B during cooldown (14:51:00Z < 14:47:00Z + 5m) -> 0 Jev calls, no double claim
    const storeB = makeDurableStore()
    const scMid = buildScenarioHold({ fillAt, observedAt: midObs, bidPrice: last - 0.01, askPrice: last + 0.01 })
    await runConsult({
      cycle: scMid.cycle,
      hold: scMid.hold,
      marketData: md.service,
      store: storeB,
      client: {
        evaluate: (req) => {
          jevCalls += 1
          return Effect.sync(() => makeAdviceResponse(req, midObs, 'HOLD'))
        },
      },
      beforeMs,
    })
    expect(jevCalls).toBe(1)
    expect(sharedClaims.length).toBe(1)

    // After 5m cooldown (14:52:00Z) -> fresh store B recovers and consults cleanly
    const scReady = buildScenarioHold({ fillAt, observedAt: readyObs, bidPrice: last - 0.01, askPrice: last + 0.01 })
    await runConsult({
      cycle: scReady.cycle,
      hold: scReady.hold,
      marketData: md.service,
      store: storeB,
      client: {
        evaluate: (req) => {
          jevCalls += 1
          return Effect.sync(() => makeAdviceResponse(req, readyObs, 'HOLD'))
        },
      },
      beforeMs,
    })
    expect(jevCalls).toBe(2)
    expect(sharedClaims.map((c) => c.checkpointMinuteEndAt)).toEqual([
      '2026-09-04T14:47:00.000Z',
      '2026-09-04T14:52:00.000Z',
    ])
  })

  test('expires cached window when a hidden bar revision becomes available at identical streaming offsets', async () => {
    const fillAt = '2026-09-04T15:30:00.000Z'
    const t0 = '2026-09-04T15:51:01.000Z'
    const t1 = '2026-09-04T15:51:02.000Z'
    const tMid = '2026-09-04T15:51:10.000Z'
    const tAvail = '2026-09-04T15:51:20.000Z'
    const tAvailMs = Date.parse(tAvail)
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')
    const base = fixtureEntryMeta(fillAt)
    const sign = base.short ? 1 : -1
    const adversePrice = base.entryPrice * (1 + sign * 0.0005)
    const neutralPrice = base.entryPrice * (1 - sign * 0.001)
    const bid = adversePrice - 0.01
    const ask = adversePrice + 0.01

    const buildHold = (observedAt: string) =>
      buildScenarioHold({
        fillAt,
        observedAt,
        bidPrice: bid,
        askPrice: ask,
        bidSize: 1,
        askSize: 1,
      })

    const scSeed = buildHold(t1)
    const seedQuery = Result.getOrThrow(
      jevObservationQuery(scSeed.cycle, v60, baseCalendar, t1, JevPurpose.Manage, v60.candidateSymbols),
    )
    const raw = makeIntradayMomentumTestSnapshot(v60, { ...seedQuery, archiveWatermarks: [] }, { [base.symbol]: 0 })
    const startMs = Math.floor(Date.parse(fillAt) / 60_000) * 60_000
    const latestMinuteMs = Date.parse(seedQuery.rangeEndAt) - 60_000
    const prevMinuteMs = latestMinuteMs - 60_000

    const adjustedBars = raw.bars.map((bar) => {
      if (bar.symbol !== base.symbol) return bar
      const barMs = Date.parse(bar.eventAt)
      if (barMs < startMs) return bar
      const close = barMs === prevMinuteMs ? adversePrice : neutralPrice
      return {
        ...bar,
        open: close,
        high: close + 0.01,
        low: close - 0.01,
        close,
        volume: 1000,
        vwap: close,
        ingestedAt: '2026-09-04T15:51:00.200Z',
      }
    })
    const latestBar = adjustedBars.find(
      (bar) => bar.symbol === base.symbol && Date.parse(bar.eventAt) === latestMinuteMs,
    )
    if (latestBar === undefined) throw new Error('expected latest minute bar in fixture')
    const maxBarOffset = raw.bars.reduce(
      (max, bar) => (BigInt(bar.sourceOffset) > max ? BigInt(bar.sourceOffset) : max),
      0n,
    )
    const revisedLatestBar: IntradayBar = {
      ...latestBar,
      sourceOffset: (maxBarOffset + 1n).toString(),
      open: neutralPrice,
      high: Math.max(neutralPrice, adversePrice) + 0.01,
      low: Math.min(neutralPrice, adversePrice) - 0.01,
      close: adversePrice,
      vwap: adversePrice,
      ingestedAt: '2026-09-04T15:51:19.500Z',
    }
    const universe = {
      universeId: seedQuery.universeId,
      universeSymbolHash: seedQuery.universeSymbolHash,
      symbols: seedQuery.universe,
      topics: { ...seedQuery.sourceTopics, features: intradayMomentumFeatureTopic },
    }
    const baseAvailableMs = Date.parse('2026-09-04T15:51:00.500Z')
    const quoteTimes = [t0, t1, tMid, tAvail]
    const maxQuoteOffset = raw.quotes.reduce(
      (max, row) => (BigInt(row.sourceOffset) > max ? BigInt(row.sourceOffset) : max),
      0n,
    )
    let nextQuoteOffset = maxQuoteOffset + 1n
    const extraQuotes = quoteTimes.flatMap((observedAt) =>
      raw.quotes.map((q) => ({
        ...q,
        sourceOffset: (nextQuoteOffset++).toString(),
        eventAt: observedAt,
        ingestedAt: observedAt,
      })),
    )

    let projection = emptyStreamingProjection('hidden-revision-epoch')
    for (const record of [...adjustedBars, ...raw.quotes, ...raw.trades].sort(
      (a, b) => a.sourceTopic.localeCompare(b.sourceTopic) || Number(BigInt(a.sourceOffset) - BigInt(b.sourceOffset)),
    )) {
      projection = incorporateRecordedMarketValue(projection, record, universe, baseAvailableMs)
    }
    for (const extraQuote of extraQuotes) {
      projection = incorporateRecordedMarketValue(projection, extraQuote, universe, Date.parse(extraQuote.eventAt))
    }
    // Incorporate the revised bar into the projection with availableAtMs strictly after t1/tMid.
    projection = incorporateRecordedMarketValue(projection, revisedLatestBar, universe, tAvailMs)

    const expectedFeatureStartMs = Math.max(
      Date.parse(seedQuery.rangeEndAt) - 30 * 60_000,
      Date.parse(seedQuery.rangeStartAt),
    )
    let featureOffset = 0
    const addFeatureForBars = (symbol: string, barsForSymbol: readonly IntradayBar[], availableAtMs: number) => {
      const windowBars = barsForSymbol.filter((bar) => Date.parse(bar.eventAt) >= expectedFeatureStartMs)
      if (
        windowBars.length === 0 ||
        !windowBars.some((bar) => Date.parse(bar.eventAt) === Date.parse(seedQuery.rangeEndAt) - 60_000)
      )
        return
      const material = {
        schemaVersion: MarketFeatureContract.V1,
        definitionId: MarketFeatureDefinition.ObservedPriceWindow,
        definitionHash: retainedEquityMarketProfile.streamingInput.requiredDefinitionHash,
        provider: 'alpaca',
        feed: 'iex',
        delayClass: 'real_time_exchange_only',
        universeId: seedQuery.universeId,
        universeSymbolHash: seedQuery.universeSymbolHash,
        symbol,
        sessionDate: seedQuery.sessionDate,
        sessionPolicy: MarketFeatureSessionPolicy.IexClockSegments,
        windowStartMs: expectedFeatureStartMs,
        windowEndMs: Date.parse(seedQuery.rangeEndAt),
        inputs: windowBars.map((bar) => ({
          eventTimeNanos: intradayInstantNanos(bar.eventAt).toString(),
          ingestionTimeNanos: intradayInstantNanos(bar.ingestedAt).toString(),
          sourceTopic: bar.sourceTopic,
          sourcePartition: bar.sourcePartition,
          sourceOffset: bar.sourceOffset,
          contentHash: Result.getOrThrow(featureBarContentHash(bar)),
        })),
        values: {
          referencePriceMicros: Result.getOrThrow(numberToMicros(windowBars[0]!.open, 'open')).toString(),
          rangeHighPriceMicros: Result.getOrThrow(
            numberToMicros(Math.max(...windowBars.map((bar) => bar.high)), 'high'),
          ).toString(),
          rangeLowPriceMicros: Result.getOrThrow(
            numberToMicros(Math.min(...windowBars.map((bar) => bar.low)), 'low'),
          ).toString(),
          lastClosePriceMicros: Result.getOrThrow(numberToMicros(windowBars.at(-1)!.close, 'close')).toString(),
          totalVolumeMicros: Result.getOrThrow(
            numberToMicros(
              windowBars.reduce((total, bar) => total + bar.volume, 0),
              'volume',
            ),
          ).toString(),
        },
      }
      const feature = Result.getOrThrow(
        decodeRollingMarketFeature({
          material,
          featureId: Result.getOrThrow(canonicalHashV1Result(material)),
          computedAtMs: availableAtMs,
          producerRevision: 'fixture',
        }),
      )
      projection = incorporateMarketRecord(
        projection,
        {
          topic: intradayMomentumFeatureTopic,
          partition: 0,
          offset: String(featureOffset++),
          value: JSON.stringify(feature),
        },
        universe,
        availableAtMs,
      )
    }
    for (const symbol of seedQuery.symbols ?? []) {
      addFeatureForBars(
        symbol,
        adjustedBars.filter((bar) => bar.symbol === symbol),
        baseAvailableMs,
      )
    }
    addFeatureForBars(
      base.symbol,
      adjustedBars
        .filter((bar) => bar.symbol === base.symbol)
        .map((bar) => (Date.parse(bar.eventAt) === latestMinuteMs ? revisedLatestBar : bar)),
      tAvailMs,
    )

    const positions = Object.values(universe.topics)
      .sort()
      .map((topic) => ({
        topic,
        partition: 0,
        offset: String(BigInt(projection.offsets.get(`${topic}:0`) ?? '-1') + 1n),
      }))
    const cut = {
      projection,
      consumerSequence:
        adjustedBars.length + raw.quotes.length + raw.trades.length + extraQuotes.length + featureOffset + 1,
      positions,
      deliveredPositions: positions,
      bootstrap: {
        schemaVersion: 'bayn.kafka-bootstrap.v1' as const,
        epoch: projection.epoch,
        observedAtMs: baseAvailableMs - 1000,
        lowerTimestampMs: Date.parse(seedQuery.rangeStartAt) - 5000,
        timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
        partitions: positions.map((position) => ({
          topic: position.topic,
          partition: position.partition,
          logStartOffset: '0',
          startOffset: '0',
          endOffset: position.offset,
        })),
      },
    }

    let snapshotLoads = 0
    let pricingRefreshes = 0
    const seenBarPositions: string[] = []
    const observedPendingMaps: (Readonly<Record<string, number>> | undefined)[] = []
    const marketData: IntradayMarketDataService = {
      check: Effect.void,
      verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
      loadSnapshot: (query) =>
        Effect.sync(() => {
          const snap = Result.getOrThrow(constructStreamingSnapshot(cut, query))
          if (query.purpose === IntradaySnapshotPurpose.Liquidation) {
            pricingRefreshes += 1
            return snap
          }
          snapshotLoads += 1
          const barPos = snap.manifest.streaming.positions
            .filter((pos) => pos.topic === snap.manifest.sourceTopics.bars)
            .map((pos) => `${pos.partition}:${pos.offset}`)
            .join(',')
          seenBarPositions.push(barPos)
          observedPendingMaps.push(pendingBarRevisionAvailableAtForSnapshot(snap))
          return snap
        }),
    }

    const tracking = makeTrackingStore()
    let jevCalls = 0
    const makeClient = (at: string) => ({
      evaluate: (req: Parameters<typeof makeAdviceResponse>[0]) => {
        jevCalls += 1
        return Effect.sync(() => makeAdviceResponse(req, at, 'EXIT'))
      },
    })

    // t1: neutral revision 1 visible; revision 2 hidden until tAvail -> caches [t1, tAvail).
    const r1 = await runConsult({
      cycle: scSeed.cycle,
      hold: scSeed.hold,
      marketData,
      store: tracking.store,
      client: makeClient(t1),
      beforeMs,
    })
    expect(r1).toBeUndefined()
    expect(jevCalls).toBe(0)
    expect(tracking.historyReads).toBe(1)
    expect(snapshotLoads).toBe(1)
    expect(observedPendingMaps[0]?.[base.symbol]).toBe(tAvailMs)

    // tMid < tAvail: cache hits (0 extra DB reads or snapshot loads).
    const scMid = buildHold(tMid)
    const rMid = await runConsult({
      cycle: scMid.cycle,
      hold: scMid.hold,
      marketData,
      store: tracking.store,
      client: makeClient(tMid),
      beforeMs,
    })
    expect(rMid).toBeUndefined()
    expect(jevCalls).toBe(0)
    expect(tracking.historyReads).toBe(1)
    expect(snapshotLoads).toBe(1)

    // t0 < t1 (backward replay in same minute): must NOT hit entry cached at t1.
    const scBack = buildHold(t0)
    const rBack = await runConsult({
      cycle: scBack.cycle,
      hold: scBack.hold,
      marketData,
      store: tracking.store,
      client: makeClient(t0),
      beforeMs,
    })
    expect(rBack).toBeUndefined()
    expect(jevCalls).toBe(0)
    expect(tracking.historyReads).toBe(2)
    expect(snapshotLoads).toBe(2)

    // t2 === tAvail with IDENTICAL streaming.positions: cache expires, reloads revision 2, consults Jev -> EXIT.
    const scAvail = buildHold(tAvail)
    const r2 = await runConsult({
      cycle: scAvail.cycle,
      hold: scAvail.hold,
      marketData,
      store: tracking.store,
      client: makeClient(tAvail),
      beforeMs,
    })
    expect(r2?.reason).toBe(JevExitReason.JevExitAdvice)
    expect(jevCalls).toBe(1)
    expect(tracking.historyReads).toBe(3)
    expect(snapshotLoads).toBe(3)
    expect(pricingRefreshes).toBe(1)
    expect(observedPendingMaps[2]?.[base.symbol]).toBeUndefined()
    expect(seenBarPositions[0]).toBe(seenBarPositions[2])
  })

  test('fails closed and skips window caching for unowned snapshot copies lacking pending revision metadata', async () => {
    const fillAt = '2026-09-04T14:30:00.000Z'
    const t1 = '2026-09-04T14:46:10.000Z'
    const t2 = '2026-09-04T14:46:20.000Z'
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')
    const base = fixtureEntryMeta(fillAt)
    const sign = base.short ? 1 : -1
    const closes = Array.from({ length: 22 }, (_, i) => base.entryPrice * (1 - sign * (0.0005 + i * 0.00005)))
    const last = closes.at(-1)!
    const md = makeMarketData({
      symbol: base.symbol,
      fillAt,
      closesForQuery: () => closes,
      quoteBidAsk: () => ({ bid: last - 0.01, ask: last + 0.01, bidSize: 1, askSize: 1 }),
      // Shallow copy drops internal brand slots, simulating an unowned mock snapshot.
      customizeSnapshot: (snap) => ({ ...snap }),
    })
    const tracking = makeTrackingStore()
    let jevCalls = 0
    const client = {
      evaluate: (req: Parameters<typeof makeAdviceResponse>[0]) => {
        jevCalls += 1
        return Effect.sync(() => makeAdviceResponse(req, t1, 'HOLD'))
      },
    }
    const sc1 = buildScenarioHold({
      fillAt,
      observedAt: t1,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 1,
      askSize: 1,
    })
    const sc2 = buildScenarioHold({
      fillAt,
      observedAt: t2,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 1,
      askSize: 1,
    })
    await runConsult({
      cycle: sc1.cycle,
      hold: sc1.hold,
      marketData: md.service,
      store: tracking.store,
      client,
      beforeMs,
    })
    await runConsult({
      cycle: sc2.cycle,
      hold: sc2.hold,
      marketData: md.service,
      store: tracking.store,
      client,
      beforeMs,
    })
    expect(jevCalls).toBe(0)
    expect(tracking.historyReads).toBe(2)
    expect(md.queries.length).toBe(2)
  })

  test('compareJevExitUrgency prioritizes FAILED_TRADE drawdown ahead of SUSTAINED_WINNER giveback and tie-breaks deterministically', () => {
    const makeEntry = (
      symbol: string,
      facts: {
        readonly actionableZone: 'FAILED_TRADE' | 'SUSTAINED_WINNER'
        readonly netUnrealizedBps: number
        readonly barConfirmedGivebackBps?: number | null
        readonly sustainedPeakFavorableExcursionBps?: number | null
        readonly peakFavorableExcursionBps?: number | null
      },
    ) => ({
      symbol,
      ...facts,
      barConfirmedGivebackBps: facts.barConfirmedGivebackBps ?? null,
      sustainedPeakFavorableExcursionBps: facts.sustainedPeakFavorableExcursionBps ?? null,
      peakFavorableExcursionBps: facts.peakFavorableExcursionBps ?? null,
    })

    const ordered = [
      makeEntry('AMD', {
        actionableZone: 'SUSTAINED_WINNER',
        netUnrealizedBps: 30,
        barConfirmedGivebackBps: 18,
        sustainedPeakFavorableExcursionBps: 50,
      }),
      makeEntry('INTC', {
        actionableZone: 'SUSTAINED_WINNER',
        netUnrealizedBps: 20,
        barConfirmedGivebackBps: 28,
        sustainedPeakFavorableExcursionBps: 50,
      }),
      makeEntry('NFLX', {
        actionableZone: 'SUSTAINED_WINNER',
        netUnrealizedBps: 15,
        barConfirmedGivebackBps: 18,
        peakFavorableExcursionBps: 48,
      }),
      makeEntry('MSFT', { actionableZone: 'FAILED_TRADE', netUnrealizedBps: -22 }),
      makeEntry('NVDA', { actionableZone: 'FAILED_TRADE', netUnrealizedBps: -65 }),
      makeEntry('AAPL', { actionableZone: 'FAILED_TRADE', netUnrealizedBps: -22 }),
    ].toSorted(compareJevExitUrgency)

    expect(ordered.map((item) => item.symbol)).toEqual(['NVDA', 'AAPL', 'MSFT', 'INTC', 'NFLX', 'AMD'])
  })

  test('recovers a durable EXIT after failed liquidation refresh before cooldown suppresses new inference', async () => {
    const fillAt = '2026-09-04T14:31:00.000Z'
    const t0 = '2026-09-04T14:47:10.000Z'
    const t1 = '2026-09-04T14:47:11.000Z'
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')
    const base = fixtureEntryMeta(fillAt)
    const sign = base.short ? 1 : -1
    const closes = Array.from({ length: 18 }, (_, i) => base.entryPrice * (1 + sign * (0.0005 + i * 0.0001)))
    const last = closes.at(-1)!
    let failNextLiquidation = true
    const md = makeMarketData({
      symbol: base.symbol,
      fillAt,
      closesForQuery: () => closes,
      quoteBidAsk: () => ({ bid: last - 0.01, ask: last + 0.01, bidSize: 500, askSize: 500 }),
    })
    const flakyMarketData: IntradayMarketDataService = {
      ...md.service,
      loadSnapshot: (query) =>
        query.purpose === IntradaySnapshotPurpose.Liquidation && failNextLiquidation
          ? Effect.sync(() => {
              failNextLiquidation = false
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  retryableOperationalError({
                    component: 'market-data',
                    operation: 'load',
                    message: 'transient quote failure',
                  }),
                ),
              ),
            )
          : md.service.loadSnapshot(query),
    }
    const tracking = makeTrackingStore()
    let jevCalls = 0
    const client = {
      evaluate: (req: Parameters<typeof makeAdviceResponse>[0]) => {
        jevCalls += 1
        return Effect.sync(() => makeAdviceResponse(req, t0, 'EXIT'))
      },
    }
    const sc0 = buildScenarioHold({
      symbol: base.symbol,
      fillAt,
      observedAt: t0,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 500,
      askSize: 500,
    })
    const first = await runConsult({
      cycle: sc0.cycle,
      hold: sc0.hold,
      marketData: flakyMarketData,
      store: tracking.store,
      client,
      beforeMs,
    })
    expect(first).toBeUndefined()
    expect(jevCalls).toBe(1)
    expect(tracking.recorded.length).toBe(1)
    expect(tracking.recorded[0]?.action).toBe('EXIT')
    expect(tracking.recorded[0]?.facts).toBeDefined()

    const sc1 = buildScenarioHold({
      symbol: base.symbol,
      fillAt,
      observedAt: t1,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 500,
      askSize: 500,
    })
    const recovered = await runConsult({
      cycle: sc1.cycle,
      hold: sc1.hold,
      marketData: flakyMarketData,
      store: tracking.store,
      client,
      beforeMs,
    })
    expect(jevCalls).toBe(1)
    expect(tracking.claimCalls).toBe(1)
    expect(tracking.recorded.length).toBe(1)
    expect(recovered?.reason).toBe(JevExitReason.JevExitAdvice)
  })

  test('discards recovered EXIT on generation, quantity, stop, policy, deadline, or committed closing intent changes', async () => {
    const fillAt = '2026-09-04T14:31:00.000Z'
    const t0 = '2026-09-04T14:47:10.000Z'
    const t1 = '2026-09-04T14:47:11.000Z'
    const tExpired = '2026-09-04T14:47:20.000Z'
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')
    const base = fixtureEntryMeta(fillAt)
    const sign = base.short ? 1 : -1
    const closes = Array.from({ length: 18 }, (_, i) => base.entryPrice * (1 + sign * (0.0005 + i * 0.0001)))
    const last = closes.at(-1)!
    let failLiquidation = true
    const md = makeMarketData({
      symbol: base.symbol,
      fillAt,
      closesForQuery: () => closes,
      quoteBidAsk: () => ({ bid: last - 0.01, ask: last + 0.01, bidSize: 500, askSize: 500 }),
    })
    const flakyMd: IntradayMarketDataService = {
      ...md.service,
      loadSnapshot: (query) =>
        query.purpose === IntradaySnapshotPurpose.Liquidation && failLiquidation
          ? Effect.fail(retryableOperationalError({ component: 'market-data', operation: 'load', message: 'fail' }))
          : md.service.loadSnapshot(query),
    }
    const tracking = makeTrackingStore()
    let jevCalls = 0
    const client = {
      evaluate: (req: Parameters<typeof makeAdviceResponse>[0]) => {
        jevCalls += 1
        return Effect.sync(() => makeAdviceResponse(req, t0, 'EXIT'))
      },
    }
    const sc0 = buildScenarioHold({
      symbol: base.symbol,
      fillAt,
      observedAt: t0,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 500,
      askSize: 500,
    })
    await runConsult({ cycle: sc0.cycle, hold: sc0.hold, marketData: flakyMd, store: tracking.store, client, beforeMs })
    failLiquidation = false
    expect(jevCalls).toBe(1)

    // Changed generation
    const wrongGen = buildScenarioHold({
      symbol: base.symbol,
      fillAt,
      observedAt: t1,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 500,
      askSize: 500,
      generationHash: '9'.repeat(64),
    })
    expect(
      await runConsult({
        cycle: wrongGen.cycle,
        hold: wrongGen.hold,
        marketData: flakyMd,
        store: tracking.store,
        client,
        beforeMs,
      }),
    ).toBeUndefined()

    // Changed remaining quantity (recorded EXIT quantity differs from live position)
    const wrongQtyBase = buildScenarioHold({
      symbol: base.symbol,
      fillAt,
      observedAt: t1,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 500,
      askSize: 500,
    })
    const wrongQtyStore: JevExitAdviceStore['Service'] = {
      ...tracking.store,
      readPositionHistory: (input) =>
        tracking.store.readPositionHistory(input).pipe(
          Effect.map((history) =>
            history.pendingExit === undefined || !isIncumbentExitAdviceFacts(history.pendingExit.facts)
              ? history
              : {
                  ...history,
                  pendingExit: {
                    ...history.pendingExit,
                    facts: {
                      ...history.pendingExit.facts,
                      quantityAtoms: (BigInt(history.pendingExit.facts.quantityAtoms) / 2n).toString(),
                    },
                  },
                },
          ),
        ),
    }
    expect(
      await runConsult({
        cycle: wrongQtyBase.cycle,
        hold: wrongQtyBase.hold,
        marketData: flakyMd,
        store: wrongQtyStore,
        client,
        beforeMs,
      }),
    ).toBeUndefined()

    // Changed active stop price (e.g. BE30 moved stop)
    const wrongStop = buildScenarioHold({
      symbol: base.symbol,
      fillAt,
      observedAt: t1,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 500,
      askSize: 500,
      activeStopPriceMicros: (BigInt(base.stopPriceMicros) + (base.short ? -10_000n : 10_000n)).toString(),
    })
    expect(
      await runConsult({
        cycle: wrongStop.cycle,
        hold: wrongStop.hold,
        marketData: flakyMd,
        store: tracking.store,
        client,
        beforeMs,
      }),
    ).toBeUndefined()

    // Expired original deadline
    const expired = buildScenarioHold({
      symbol: base.symbol,
      fillAt,
      observedAt: tExpired,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 500,
      askSize: 500,
    })
    expect(
      await runConsult({
        cycle: expired.cycle,
        hold: expired.hold,
        marketData: flakyMd,
        store: tracking.store,
        client,
        beforeMs,
      }),
    ).toBeUndefined()

    // Already committed closing intent -> discarded
    const reqId = tracking.recorded[0]!.request.requestId
    tracking.actionStatusByRequestId.set(reqId, 'CLOSING_INTENT_COMMITTED')
    const committed = buildScenarioHold({
      symbol: base.symbol,
      fillAt,
      observedAt: t1,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 500,
      askSize: 500,
    })
    expect(
      await runConsult({
        cycle: committed.cycle,
        hold: committed.hold,
        marketData: flakyMd,
        store: tracking.store,
        client,
        beforeMs,
      }),
    ).toBeUndefined()

    // Accepted cancel -> awaits publication without second Jev call or re-cancel
    tracking.actionStatusByRequestId.set(reqId, 'PROTECTION_CANCEL_ACCEPTED')
    const preparedAccepted = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(t1))
        return yield* prepareJevPositionExitConsultation({
          cycle: committed.cycle,
          calendar: baseCalendar,
          marketData: flakyMd,
          hold: committed.hold,
          beforeMs,
          loadContextSnapshot: makeJevExitContextLoader(flakyMd),
        })
      }).pipe(
        Effect.provideService(JevExitAdviceStore, tracking.store),
        Effect.provideService(JevClient, client),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(preparedAccepted?.mode).toBe('AWAIT_CANCEL_PUBLICATION')
    expect(jevCalls).toBe(1)
  })

  test('bounds optional history and claim timeoutMs to actual remaining slack', async () => {
    const fillAt = '2026-09-04T14:31:00.000Z'
    const t0 = '2026-09-04T14:47:10.000Z'
    // Position still has >120s remaining, while a sibling deadline 30_650 ms away leaves 650 ms of optional slack (<750 ms).
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')
    const passDeadlineMs = Date.parse(t0) + 30_650
    const base = fixtureEntryMeta(fillAt)
    const sign = base.short ? 1 : -1
    const closes = Array.from({ length: 18 }, (_, i) => base.entryPrice * (1 + sign * (0.0005 + i * 0.0001)))
    const last = closes.at(-1)!
    const md = makeMarketData({
      symbol: base.symbol,
      fillAt,
      closesForQuery: () => closes,
      quoteBidAsk: () => ({ bid: last - 0.01, ask: last + 0.01, bidSize: 500, askSize: 500 }),
    })
    const tracking = makeTrackingStore()
    const client = {
      evaluate: (req: Parameters<typeof makeAdviceResponse>[0]) =>
        Effect.sync(() => makeAdviceResponse(req, t0, 'HOLD')),
    }
    const sc = buildScenarioHold({
      symbol: base.symbol,
      fillAt,
      observedAt: t0,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 500,
      askSize: 500,
    })
    await runConsult({
      cycle: sc.cycle,
      hold: sc.hold,
      marketData: md.service,
      store: tracking.store,
      client,
      beforeMs,
      passDeadlineMs,
    })
    expect(tracking.historyTimeouts[0]).toBe(650)
    expect(tracking.claimTimeouts[0]).toBe(650)
  })

  test('preserves recorded checkpointMinuteEndAt when recovering EXIT across a minute slot boundary', async () => {
    const fillAt = '2026-09-04T14:31:00.000Z'
    const t0 = '2026-09-04T14:47:58.000Z'
    const t1 = '2026-09-04T14:48:02.000Z'
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')
    const base = fixtureEntryMeta(fillAt)
    const sign = base.short ? 1 : -1
    const closes = Array.from({ length: 18 }, (_, i) => base.entryPrice * (1 + sign * (0.0005 + i * 0.0001)))
    const last = closes.at(-1)!
    let failLiquidation = true
    const md = makeMarketData({
      symbol: base.symbol,
      fillAt,
      closesForQuery: () => closes,
      quoteBidAsk: () => ({ bid: last - 0.01, ask: last + 0.01, bidSize: 500, askSize: 500 }),
    })
    const flakyMd: IntradayMarketDataService = {
      ...md.service,
      loadSnapshot: (query) =>
        query.purpose === IntradaySnapshotPurpose.Liquidation && failLiquidation
          ? Effect.sync(() => {
              failLiquidation = false
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  retryableOperationalError({ component: 'market-data', operation: 'load', message: 'fail' }),
                ),
              ),
            )
          : md.service.loadSnapshot(query),
    }
    const tracking = makeTrackingStore()
    let jevCalls = 0
    const client = {
      evaluate: (req: Parameters<typeof makeAdviceResponse>[0]) => {
        jevCalls += 1
        return Effect.sync(() => makeAdviceResponse(req, t0, 'EXIT'))
      },
    }
    const sc0 = buildScenarioHold({
      symbol: base.symbol,
      fillAt,
      observedAt: t0,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 500,
      askSize: 500,
    })
    expect(
      await runConsult({
        cycle: sc0.cycle,
        hold: sc0.hold,
        marketData: flakyMd,
        store: tracking.store,
        client,
        beforeMs,
      }),
    ).toBeUndefined()
    expect(jevCalls).toBe(1)
    expect(tracking.recorded[0]?.checkpointMinuteEndAt).toBe('2026-09-04T14:47:00.000Z')

    const sc1 = buildScenarioHold({
      symbol: base.symbol,
      fillAt,
      observedAt: t1,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 500,
      askSize: 500,
    })
    const recovered = await runConsult({
      cycle: sc1.cycle,
      hold: sc1.hold,
      marketData: flakyMd,
      store: tracking.store,
      client,
      beforeMs,
    })
    expect(jevCalls).toBe(1)
    expect(recovered?.reason).toBe(JevExitReason.JevExitAdvice)
    if (recovered?.evidence.trigger.reason !== JevExitReason.JevExitAdvice) {
      throw new Error('expected JevExitAdvice trigger')
    }
    const advice = recovered.evidence.trigger.advice
    expect(advice.checkpointMinuteEndAt).toBe('2026-09-04T14:47:00.000Z')
    expect(advice.schemaVersion).toBe('bayn.jev-exit-advice.v1')
    if (advice.schemaVersion !== 'bayn.jev-exit-advice.v1') {
      throw new Error('Expected incumbent exit advice')
    }
    expect(
      Result.isSuccess(
        verifyJevExitAdviceTrigger({
          cycleId: sc1.cycle.identity.cycleId,
          entryDecisionHash: sc1.hold.entryDecisionHash,
          symbol: base.symbol,
          positionSide: base.short ? 'SHORT' : 'LONG',
          firstFillOccurredAt: fillAt,
          exitObservedAt: recovered.observedAt,
          decisionDelaySeconds: v60.decisionDelaySeconds,
          inferenceValidityMs: v60.inferenceValidityMs,
          advice,
        }),
      ),
    ).toBe(true)
  })

  test('async exit-advice dispatcher offloads Jev HTTP off the consultation tick and next tick recovers EXIT cleanly', async () => {
    const fillAt = '2026-09-04T14:31:00.000Z'
    const t0 = '2026-09-04T14:47:10.000Z'
    const t1 = '2026-09-04T14:47:12.500Z'
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')
    const base = fixtureEntryMeta(fillAt)
    const sign = base.short ? 1 : -1
    const closes = Array.from({ length: 18 }, (_, i) => base.entryPrice * (1 + sign * (0.0005 + i * 0.0001)))
    const last = closes.at(-1)!
    const md = makeMarketData({
      symbol: base.symbol,
      fillAt,
      closesForQuery: () => closes,
      quoteBidAsk: () => ({ bid: last - 0.01, ask: last + 0.01, bidSize: 500, askSize: 500 }),
    })

    const claimedRequests = new Map<
      string,
      {
        readonly request: JevExitAdviceEvaluationRequest
        readonly entryDecisionHash: string
        readonly checkpointMinuteEndAt: string
        recordedOutcome?: {
          readonly action: 'HOLD' | 'EXIT'
          readonly subreason: 'FAILED_THESIS' | 'PROTECT_WINNER' | null
          readonly receiptHash: string
          readonly completedAt: string
          readonly outcomeStatus: 'RECEIVED' | 'FAILED'
        }
      }
    >()
    const tracking = makeTrackingStore()
    const asyncStore: JevExitAdviceStore['Service'] = {
      ...tracking.store,
      claimRequest: (input) =>
        tracking.store.claimRequest(input).pipe(
          Effect.tap((status) =>
            Effect.sync(() => {
              if (status === 'CLAIMED') {
                claimedRequests.set(input.request.requestId, {
                  request: input.request,
                  entryDecisionHash: input.entryDecisionHash,
                  checkpointMinuteEndAt: input.checkpointMinuteEndAt,
                })
              }
            }),
          ),
        ),
      recordOutcome: (input) =>
        tracking.store.recordOutcome(input).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              const existing = claimedRequests.get(input.request.requestId)
              if (existing !== undefined) {
                existing.recordedOutcome = {
                  action: input.action,
                  subreason: input.subreason,
                  receiptHash: input.receipt.receiptHash,
                  completedAt: input.receipt.completedAt,
                  outcomeStatus: input.receipt.outcome.status,
                }
              }
            }),
          ),
        ),
      claimExecution: (input) =>
        Effect.gen(function* () {
          const existing = claimedRequests.get(input.request.requestId)
          if (existing !== undefined) {
            if (existing.recordedOutcome !== undefined) {
              return { status: 'ALREADY_RECORDED' as const, recordedOutcome: existing.recordedOutcome }
            }
            return { status: 'ALREADY_CLAIMED_UNRECORDED' as const }
          }
          const claimed = yield* tracking.store.claimRequest(input)
          if (claimed !== 'CLAIMED') return { status: 'SLOT_ALREADY_CLAIMED' as const }
          claimedRequests.set(input.request.requestId, {
            request: input.request,
            entryDecisionHash: input.entryDecisionHash,
            checkpointMinuteEndAt: input.checkpointMinuteEndAt,
          })
          return { status: 'CLAIMED' as const }
        }),
    }

    let jevCalls = 0
    const client: JevClient['Service'] = {
      evaluate: (req) =>
        Effect.sync(() => {
          jevCalls += 1
          return makeAdviceResponse(req, '2026-09-04T14:47:11.000Z', 'EXIT')
        }),
    }

    // Tick 1: with async dispatcher active, enqueue dispatch without claiming in the controller tick or calling Jev HTTP.
    const sc0 = buildScenarioHold({
      symbol: base.symbol,
      fillAt,
      observedAt: t0,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 500,
      askSize: 500,
    })
    const dispatches: ExitAdviceStepDispatch[] = []
    const tick1Result = await Effect.runPromise(
      withExitAdviceAsyncDispatcher(
        {
          canEnqueue: () => dispatches.length < 8,
          enqueue: (dispatch) => {
            dispatches.push(dispatch)
            return true
          },
        },
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(t0))
          const prepared = yield* prepareJevPositionExitConsultation({
            cycle: sc0.cycle,
            hold: sc0.hold,
            calendar: baseCalendar,
            marketData: md.service,
            beforeMs,
            loadContextSnapshot: makeJevExitContextLoader(md.service),
          })
          expect(prepared?.mode).toBe('CONSULT')
          return yield* executeJevPositionExitConsultation(prepared!)
        }),
      ).pipe(
        Effect.provideService(JevExitAdviceStore, asyncStore),
        Effect.provideService(JevClient, client),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(tick1Result).toBeUndefined()
    expect(jevCalls).toBe(0)
    expect(tracking.claims).toHaveLength(0)
    expect(dispatches).toHaveLength(1)

    // Off-lock worker claims durably, executes Jev HTTP, and persists EXIT outcome.
    const workerCompletion = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-09-04T14:47:11.000Z'))
        return yield* executeJevExitAdviceInference(dispatches[0]!)
      }).pipe(
        Effect.provideService(JevExitAdviceStore, asyncStore),
        Effect.provideService(JevClient, client),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(workerCompletion).toMatchObject({ status: 'Completed', action: 'EXIT', outcomeStatus: 'RECEIVED' })
    expect(jevCalls).toBe(1)
    expect(tracking.claims).toHaveLength(1)

    // Tick 2 (triggered by worker wake): immediately recovers recorded EXIT with ZERO additional Jev HTTP calls.
    const sc1 = buildScenarioHold({
      symbol: base.symbol,
      fillAt,
      observedAt: t1,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 500,
      askSize: 500,
    })
    const recovered = await runConsult({
      cycle: sc1.cycle,
      hold: sc1.hold,
      marketData: md.service,
      store: asyncStore,
      client,
      beforeMs,
    })
    expect(jevCalls).toBe(1)
    expect(recovered?.reason).toBe(JevExitReason.JevExitAdvice)
  })

  test('async exit-advice retry after Jev call before receipt commit returns Ambiguous with zero duplicate spend or fabricated HOLD', async () => {
    const fillAt = '2026-09-04T14:31:00.000Z'
    const t0 = '2026-09-04T14:47:10.000Z'
    const beforeMs = Date.parse('2026-09-04T19:00:00.000Z')
    const base = fixtureEntryMeta(fillAt)
    const sign = base.short ? 1 : -1
    const closes = Array.from({ length: 18 }, (_, i) => base.entryPrice * (1 + sign * (0.0005 + i * 0.0001)))
    const last = closes.at(-1)!
    const md = makeMarketData({
      symbol: base.symbol,
      fillAt,
      closesForQuery: () => closes,
      quoteBidAsk: () => ({ bid: last - 0.01, ask: last + 0.01, bidSize: 500, askSize: 500 }),
    })
    const claimed = new Set<string>()
    let recordCalls = 0
    let jevCalls = 0
    const tracking = makeTrackingStore()
    const failOnceStore: JevExitAdviceStore['Service'] = {
      ...tracking.store,
      recordOutcome: () =>
        Effect.suspend(() => {
          recordCalls += 1
          return Effect.fail(
            retryableOperationalError({
              component: 'database',
              operation: 'jev-exit-advice',
              message: 'simulated crash before receipt commit',
            }),
          )
        }),
      claimExecution: (input) =>
        Effect.sync(() => {
          if (claimed.has(input.request.requestId)) {
            return { status: 'ALREADY_CLAIMED_UNRECORDED' as const }
          }
          claimed.add(input.request.requestId)
          return { status: 'CLAIMED' as const }
        }),
    }
    const client: JevClient['Service'] = {
      evaluate: (req) =>
        Effect.sync(() => {
          jevCalls += 1
          return makeAdviceResponse(req, '2026-09-04T14:47:11.000Z', 'EXIT')
        }),
    }
    const sc0 = buildScenarioHold({
      symbol: base.symbol,
      fillAt,
      observedAt: t0,
      bidPrice: last - 0.01,
      askPrice: last + 0.01,
      bidSize: 500,
      askSize: 500,
    })
    const dispatches: ExitAdviceStepDispatch[] = []
    await Effect.runPromise(
      withExitAdviceAsyncDispatcher(
        {
          canEnqueue: () => dispatches.length < 8,
          enqueue: (dispatch) => {
            dispatches.push(dispatch)
            return true
          },
        },
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(t0))
          const prepared = yield* prepareJevPositionExitConsultation({
            cycle: sc0.cycle,
            hold: sc0.hold,
            calendar: baseCalendar,
            marketData: md.service,
            beforeMs,
            loadContextSnapshot: makeJevExitContextLoader(md.service),
          })
          return yield* executeJevPositionExitConsultation(prepared!)
        }),
      ).pipe(
        Effect.provideService(JevExitAdviceStore, failOnceStore),
        Effect.provideService(JevClient, client),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(dispatches).toHaveLength(1)

    const first = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-09-04T14:47:11.000Z'))
        return yield* executeJevExitAdviceInference(dispatches[0]!).pipe(Effect.exit)
      }).pipe(
        Effect.provideService(JevExitAdviceStore, failOnceStore),
        Effect.provideService(JevClient, client),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(first._tag).toBe('Failure')
    expect(jevCalls).toBe(1)
    expect(recordCalls).toBe(1)

    const retry = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-09-04T14:47:11.500Z'))
        return yield* executeJevExitAdviceInference(dispatches[0]!)
      }).pipe(
        Effect.provideService(JevExitAdviceStore, failOnceStore),
        Effect.provideService(JevClient, client),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(retry).toMatchObject({ status: 'Ambiguous', reason: 'claim-unrecorded' })
    expect(jevCalls).toBe(1)
    expect(recordCalls).toBe(1)
  })
})
