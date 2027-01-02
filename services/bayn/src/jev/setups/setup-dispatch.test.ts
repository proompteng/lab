import { describe, expect, test } from 'bun:test'
import { zstdDecompressSync } from 'node:zlib'
import { Effect, FileSystem, Layer, Logger, Redacted, Result } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'
import { NodeServices } from '@effect/platform-node'

import { canonicalHashV1Result } from '../../hash'
import { IntradaySnapshotPurpose, type IntradayMarketDataService } from '../../market-data/intraday/model'
import { persistIntradayRecordRows } from '../../market-data/intraday/verification'
import { quantityScale } from '../../quantity'
import { reconciledStateHash } from '../../reconciliation/broker-model'
import { activeStrategyName } from '../../strategy'
import { isShortExitPlan, type FundedEntryExitPlan } from '../../strategy/funded-exit-plan'
import { makeIntradayMomentumTestSnapshot } from '../../strategy/intraday-momentum/test-support'
import { XENON_ORDER_TAGS } from '../../strategy/xenon-intraday-core/signals'
import { streamingFixtureFromRaw } from '../../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../../time'
import { JevBatchPlanVersion, JevCandidatePlanStatus, decodeJevBatchPlan } from '../batch'
import { JevBatchStore, evaluateAdmittedJevBatch } from '../batch-evaluation'
import { JevClientLive } from '../client'
import { jevModel } from '../contract'
import {
  decideJevEntry,
  isOwnedJevEntryTarget,
  jevPlanningTargetWeights,
  JevEntryTargetSchema,
  makeJevEntryTargetSchema,
  prepareJevDecisionEvidence,
  verifiedJevEntryTargetHash,
  type JevEntryTarget,
} from '../decision'
import { entryInferenceFixtureLayer } from '../entry-inference.test-support'
import { maximumFundedBuyQuantities, maximumFundedSellQuantities } from '../entry-sizing'
import { JevEvaluationStore, makeJevDispatch, verifyDeferredXenonDispatch } from '../evaluation'
import { decodeJevEvaluationReceipt, decodeJevEvaluationRequest } from '../evidence'
import {
  decideJevExit,
  JevExitReason,
  jevMaximumHoldSchedule,
  jevPlanMaximumHoldDueAt,
  jevProtectiveStopCrossed,
  JevExitTargetSchema,
  makeJevExitTargetSchema,
} from '../exit'
import { EntryInferenceJournal } from '../entry-inference'
import { makeControlJevJournal } from '../../intraday-replay/control-jev-journal'
import { extractSetupBindingFromNumericalState } from '../setup-candidate'
import { committedTripleRisk } from '../xenon-capital'
import { executionRiskParityMode } from '../v47-equity-policy'
import { priceNumberToMicros } from '../../strategy/execution-model/fixed-point'
import {
  protectedEntryBuyPriceCeilings,
  protectedEntrySellPriceFloors,
  protectedEntryShortEligibility,
} from '../../strategy/runtime-decision'
import { compileSetupSchedule, openingDirectionalSetup, openingPairSetup, rollingSetup } from './index'
import { originatingMinuteForSetup } from './schedule'
import {
  computeExitSpreadBps,
  isExitAdviceSpreadWithinCap,
  JEV_EXIT_ADVICE_MAX_SPREAD_BPS,
  JevExitAdviceStore,
  type JevExitAdvicePositionHistory,
  type JevExitAdviceRecordedExit,
  type JevExitAdviceStoreRecordOutcomeInput,
} from '../exit-advice'
import {
  executeJevPositionExitConsultation,
  makeJevExitContextLoader,
  prepareJevPositionExitConsultation,
} from '../exit-consultation'
import { decideJevPositionHold, type JevPositionHold } from '../hold'
import { nativeJevCycleDraft, nativeJevFixture } from '../native.test-support'
import { JevPurpose } from '../portfolio'
import {
  activeJevProtocolDocument,
  candidateJevProtocolV60OrderFlowDocument,
  decodeJevProtocol,
  type JevProtocol,
} from '../protocol'
import { jevPricingQuery } from '../runtime'
import {
  makeJevTradingSignalRequest,
  prepareJevTradingSignalBatch,
  reproduceJevTradingSignalBatch,
  type JevTradingSignalOptions,
} from '../trading-signals'
import { makeV59Response } from '../v59-xenon-cutover.test-support'
import { V59XenonJevRequestSchema } from '../v59-xenon-jev-questions'
import { makeObservedEntryFixture, xenonTestSession } from '../xenon-observed.test-support'
import { OBSERVED_ON_FLAGS } from '../xenon-risk.test-support'
import { makeJevObservation, ownJevObservation } from '../observation'
import { decodeJevPortfolio } from '../portfolio'
import { v59SessionFixture } from '../v59-xenon-cutover.test-support'
import { xenonOpeningPortfolioAt } from '../native.test-support'
import { Schema } from 'effect'
import {
  decodeCycleDecisionDocument,
  decodeExecutionDecisionDocument,
  decodeRegisteredJevExecutionDecisionDocument,
  verifyJevExitTargetOnce,
  verifyOwnedJevExitTarget,
} from '../../shadow-decision-contract'
import { constructExecutionDecision, type ExecutionDecisionInput } from '../../shadow-decision'
import { adverseClosingQuotePrices, executionMarketDataBinding } from '../../observe-composition/intraday-market-data'
import { intradayReferencePrices } from '../../observe-composition/decision-builder/reference-prices'
import { managedExitHoldDueAt } from '../../observe-composition/decision-builder/closing'
import { executionRiskContext, reduceRiskInputs } from '../../observe-composition/decision-builder/risk-inputs'
import { Authority, KillState, OrderSide, OrderStatus, OrderType, TimeInForce } from '../../execution/contracts'
import { legacyAuthorityStateSchemaVersion } from '../../execution/legacy-wire'
import { makeV8PaperExecutionRiskPolicy } from '../../execution/risk-policy'
import { jevEntryPriceAllowances } from '../entry-economics'
import { CycleState } from '../../cycle/model'
import { makeInitialCycle } from '../../cycle/store/decisions'
import { bindCycleExecutionSession } from '../../execution-session'
import { planTargets, quoteBoundTargetPlannerInputSchemaVersion } from '../../target-planner'
import { isJevProtocolV52OrNewer, isJevProtocolV56OrNewer, usesTimedAlphaFilter } from '../protocol-features'
import {
  compileServingPolicy,
  incumbentXenonServingPolicy,
  verifiedSetupBuilderRevision,
  verifiedSetupBuilderRevisionForSetup,
  type AnySetupDefinition,
  type CompiledServingPolicy,
} from './index'
import {
  OPENING_RANGE_BREAKOUT_SETUP_ID,
  compileResearchOpeningRangePolicy,
  createOpeningRangeBreakoutSetup,
  openingRangeBreakoutRegistration,
  openingRangeBreakoutSetup,
} from './opening-range-breakout/registration'

const authorityGenerationHash = 'b'.repeat(64)
const decodeXenonWire = Schema.decodeUnknownSync(V59XenonJevRequestSchema)

const makeOrbEntryWirePayload = (wireRequest: Record<string, unknown>, mode: 'APPROVE' | 'ABSTAIN' | 'VETO') => {
  const questions = wireRequest['questions'] as Record<string, { type: string; criteria?: readonly unknown[] }>
  const scoreQuestion = questions['orb_directional_conviction']
  const legend = Object.fromEntries((scoreQuestion?.criteria ?? []).map((desc, idx) => [String(idx), desc]))
  const probs =
    mode === 'APPROVE'
      ? { '0': 0, '1': 0.05, '2': 0.1, '3': 0.35, '4': 0.5 }
      : { '0': 0.3, '1': 0.4, '2': 0.2, '3': 0.1, '4': 0 }
  const score = Object.entries(probs).reduce((acc, [k, v]) => acc + Number(k) * v, 0)
  return {
    model: jevModel,
    answers: {
      orb_evidence_identifiable: { type: 'noul', noul: mode === 'ABSTAIN' ? 0.35 : 0.9 },
      orb_breakout_structure: {
        type: 'choice',
        choice: mode === 'APPROVE' ? 'clean_expansion' : 'choppy_rejection',
        confidence: 0.85,
        probabilities:
          mode === 'APPROVE'
            ? { clean_expansion: 0.75, orderly_followthrough: 0.15, choppy_rejection: 0.05, exhausted_extension: 0.05 }
            : { clean_expansion: 0.1, orderly_followthrough: 0.1, choppy_rejection: 0.7, exhausted_extension: 0.1 },
      },
      orb_directional_conviction: {
        type: 'score',
        score,
        confidence: 0.85,
        probabilities: probs,
        legend,
      },
      orb_false_breakout_risk: { type: 'noul', noul: mode === 'VETO' ? 0.85 : 0.15 },
    },
    usage: { input_tokens: 320, output_tokens: 24 },
  }
}

const makeOrbExitWirePayload = (mode: 'EXIT' | 'HOLD') => ({
  model: jevModel,
  answers: {
    orb_exit_evidence_identifiable: { type: 'noul', noul: 0.92 },
    orb_reentry_posture: {
      type: 'choice',
      choice: mode === 'EXIT' ? 'failed_breakout' : 'shallow_retest',
      confidence: 0.88,
      probabilities:
        mode === 'EXIT'
          ? { failed_breakout: 0.78, shallow_retest: 0.12, stalled_inside_band: 0.1 }
          : { failed_breakout: 0.12, shallow_retest: 0.76, stalled_inside_band: 0.12 },
    },
    orb_range_failure_confirmed: { type: 'noul', noul: mode === 'EXIT' ? 0.86 : 0.2 },
  },
  usage: { input_tokens: 240, output_tokens: 18 },
})

const decompressWireBody = (request: {
  readonly body: { readonly _tag: string; readonly body?: Uint8Array }
  readonly headers: Readonly<Record<string, string | undefined>>
}): string => {
  if (request.body._tag !== 'Uint8Array' || request.body.body === undefined) {
    throw new Error('Expected Uint8Array HTTP wire body')
  }
  const bytes =
    request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(request.body.body) : request.body.body
  return Buffer.from(bytes).toString('utf8')
}

const makeMockHttpClientLayer = (handler: (parsed: Record<string, unknown>, rawJson: string) => Response) => {
  const captured: Record<string, unknown>[] = []
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const json = decompressWireBody(request as never)
      const parsed = JSON.parse(json) as Record<string, unknown>
      captured.push(parsed)
      return HttpClientResponse.fromWeb(request, handler(parsed, json))
    }),
  )
  return {
    captured,
    layer: Layer.succeed(HttpClient.HttpClient, http),
  }
}

const makeInMemoryAdviceStore = () => {
  let historyReads = 0
  let claimCalls = 0
  const claimedKeys = new Set<string>()
  const claims: { readonly checkpointMinuteEndAt: string; readonly symbol: string; readonly requestId: string }[] = []
  const recorded: JevExitAdviceStoreRecordOutcomeInput[] = []
  const store: JevExitAdviceStore['Service'] = {
    readPositionHistory: (input): Effect.Effect<JevExitAdvicePositionHistory> =>
      Effect.sync(() => {
        historyReads += 1
        const matches = claims.filter((c) => c.symbol === input.symbol)
        const latest = matches
          .map((c) => c.checkpointMinuteEndAt)
          .toSorted()
          .at(-1)
        return {
          evaluationCount: matches.length,
          latestCheckpointMinuteEndAt: latest ?? null,
        }
      }),
    claimRequest: (input) =>
      Effect.sync(() => {
        claimCalls += 1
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
    get historyReads() {
      return historyReads
    },
    get claimCalls() {
      return claimCalls
    },
  }
}

type TestProtocolDocument = typeof activeJevProtocolDocument | typeof candidateJevProtocolV60OrderFlowDocument

const buildOrbFixture = (options: {
  readonly protocolDocument: TestProtocolDocument
  readonly minute: number
  readonly direction: 'LONG' | 'SHORT'
  readonly breakingSymbol: string
  readonly breakingSymbols?: readonly string[]
  readonly breakoutStartMinute?: number
  readonly observedOffsetMs?: number
}) => {
  const { protocolDocument, minute, direction, breakingSymbol } = options
  const breakoutSymbols = new Set(options.breakingSymbols ?? [breakingSymbol])
  // Emit a first confirmed 2-bar breakout streak ending at `minute` unless overridden (e.g. streak >= 3 regressions).
  const breakoutStartMinute = options.breakoutStartMinute ?? Math.max(15, minute - 1)
  const observedOffsetMs = options.observedOffsetMs ?? 1_000
  const baseObservedAt = xenonTestSession.at(minute + 1, observedOffsetMs)
  const fixture = makeObservedEntryFixture({
    minute,
    protocolDocument: protocolDocument as Exclude<
      NonNullable<Parameters<typeof makeObservedEntryFixture>[0]>['protocolDocument'],
      undefined
    >,
    shortAllowed: true,
    closeAtMinute: (symbol, t) => {
      // OR bars t=0..14 stay cleanly bounded in [99.8, 100.2]
      if (t <= 14) return t % 2 === 0 ? 100.05 : 99.95
      if (breakoutSymbols.has(symbol) && t >= breakoutStartMinute) {
        return direction === 'LONG' ? 100.8 + (t - breakoutStartMinute) * 0.1 : 99.2 - (t - breakoutStartMinute) * 0.1
      }
      // Pre-onset and non-breaking symbols stay inside opening range
      return 100.0
    },
    transformBar: (bar, t) => {
      if (t <= 14) {
        const close = t % 2 === 0 ? 100.05 : 99.95
        return { ...bar, open: 100.0, high: 100.2, low: 99.8, close, volume: 10_000, vwap: 100.0 }
      }
      if (breakoutSymbols.has(bar.symbol) && t >= breakoutStartMinute) {
        const close =
          direction === 'LONG' ? 100.8 + (t - breakoutStartMinute) * 0.1 : 99.2 - (t - breakoutStartMinute) * 0.1
        const open = direction === 'LONG' ? close - 0.15 : close + 0.15
        return {
          ...bar,
          open,
          high: Math.max(open, close) + 0.05,
          low: Math.min(open, close) - 0.05,
          close,
          volume: 25_000,
          vwap: close,
        }
      }
      return { ...bar, open: 100.0, high: 100.1, low: 99.9, close: 100.0, volume: 8_000, vwap: 100.0 }
    },
    transformQuote: (quote, close) => ({
      ...quote,
      bidPrice: close - 0.01,
      askPrice: close + 0.01,
      bidSize: 500,
      askSize: 500,
      eventAt: utcInstantFromEpochMillis(Date.parse(baseObservedAt) - 200),
      ingestedAt: utcInstantFromEpochMillis(Date.parse(baseObservedAt) - 100),
    }),
  })
  return fixture
}

const buildOrbBatchWithCustomObservedAt = (options: {
  readonly protocolDocument: TestProtocolDocument
  readonly minute: number
  readonly direction: 'LONG' | 'SHORT'
  readonly breakingSymbol: string
  readonly observedOffsetMs: number
  readonly servingPolicy: CompiledServingPolicy<AnySetupDefinition>
}) => {
  const { protocolDocument, minute, direction, breakingSymbol, observedOffsetMs, servingPolicy } = options
  const fixture = buildOrbFixture({
    protocolDocument,
    minute,
    direction,
    breakingSymbol,
    observedOffsetMs,
  })
  const observedAt = xenonTestSession.at(minute + 1, observedOffsetMs)
  if (observedOffsetMs === 1_000) {
    const expiresAt = utcInstantFromEpochMillis(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs)
    return {
      fixture,
      expiresAt,
      batchResult: prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
        servingPolicy,
      }),
    }
  }
  // Build a genuinely signed observation at the sub-delay observedAt timestamp.
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account: { ...basePortfolio.brokerState.account, observedAt },
      positions: [],
      positionsObservedAt: observedAt,
      orders: [],
      ordersObservedAt: observedAt,
      accountingHash: basePortfolio.brokerState.accountingHash,
    }),
  )
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      concurrentDisjointPositions: true,
      brokerState: {
        ...basePortfolio.brokerState,
        account: { ...basePortfolio.brokerState.account, observedAt },
        positions: [],
        orders: [],
        positionsObservedAt: observedAt,
        ordersObservedAt: observedAt,
        reconciliation: {
          ...basePortfolio.brokerState.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: observedAt,
        },
      },
    }),
  )
  const adjustedQuery = { ...fixture.query, observedAt, archiveWatermarks: [] }
  const { snapshot: adjustedSnapshot } = streamingFixtureFromRaw(
    {
      ...fixture.raw,
      bars: fixture.bars,
      quotes: fixture.quotes,
      trades: fixture.trades,
    },
    adjustedQuery,
  )
  const session = v59SessionFixture(
    adjustedQuery.candidateSymbols ?? adjustedQuery.universe,
    accountId,
    observedAt,
    xenonTestSession.openMs,
    true,
    true,
  )
  const draft = nativeJevCycleDraft(fixture.protocol, adjustedQuery.calendar, accountId, 'a'.repeat(64))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash,
      portfolio,
      protocol: fixture.protocol,
      snapshot: adjustedSnapshot,
      xenonHistory: session.xenonHistory,
      equityShortEligibility: session.equityShortEligibility,
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  const expiresAt = utcInstantFromEpochMillis(Date.parse(observedAt) + fixture.protocol.inferenceValidityMs)
  return {
    fixture: { ...fixture, observedAt, owned, snapshot: adjustedSnapshot, portfolio, query: adjustedQuery },
    expiresAt,
    batchResult: prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8, {
      servingPolicy,
    }),
  }
}

const dispatchAndEvaluateEntry = async (options: {
  readonly batch: Result.Result.Success<ReturnType<typeof prepareJevTradingSignalBatch>>
  readonly servingPolicy: CompiledServingPolicy<AnySetupDefinition>
  readonly entryMode: 'APPROVE' | 'ABSTAIN' | 'VETO'
}) => {
  const { batch, servingPolicy, entryMode } = options
  const dispatches = batch.plan.candidates.flatMap((entry) =>
    entry.status === JevCandidatePlanStatus.Requested
      ? [
          Result.getOrThrow(
            makeJevDispatch({
              request: entry.request,
              claimedAt: batch.plan.observedAt,
              servingPolicy,
            }),
          ),
        ]
      : [],
  )
  const mockHttp = makeMockHttpClientLayer((parsed) => {
    const questions = parsed['questions'] as Record<string, unknown>
    if ('orb_evidence_identifiable' in questions) {
      return Response.json(makeOrbEntryWirePayload(parsed, entryMode))
    }
    return Response.json(makeV59Response(decodeXenonWire(parsed)))
  })
  const layer = Layer.mergeAll(
    Logger.layer([]),
    JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(mockHttp.layer)),
    entryInferenceFixtureLayer,
    Layer.succeed(JevEvaluationStore, {
      read: () => Effect.succeed(null),
      abandon: () => Effect.die('Unexpected abandonment'),
      recordAll: () => Effect.succeed(new Map()),
    }),
    Layer.succeed(JevBatchStore, {
      read: () => Effect.succeed(null),
      pending: () => Effect.succeed([]),
      begin: () => Effect.die('Already admitted'),
      finish: () => Effect.die('Incomplete batch'),
      complete: (plan, _obs, result) => Effect.succeed({ plan, result }),
    }),
  )
  const evaluated = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(batch.plan.observedAt))
      return yield* evaluateAdmittedJevBatch({ plan: batch.plan, result: null, dispatches }, batch)
    }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
  )
  return { evaluated, capturedWire: mockHttp.captured }
}

const buildManagedHoldFromEntryTarget = (options: {
  readonly protocolDocument: TestProtocolDocument
  readonly protocol: JevProtocol
  readonly symbol: string
  readonly exitPolicy: Result.Result.Success<ReturnType<typeof decideJevEntry>>['exitPolicy']
  readonly exitPlan: FundedEntryExitPlan
  readonly fillAt: string
  readonly observedAt: string
  readonly fillPrice: number
  readonly bidPrice: number
  readonly askPrice: number
}) => {
  const { protocolDocument, protocol, symbol, exitPolicy, exitPlan, fillAt, observedAt, bidPrice, askPrice } = options
  const short = isShortExitPlan(exitPlan)
  const accountId = 'orb-setup-dispatch-test'
  const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, protocolDocument)
  if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const baseSymbol = native.portfolio.entryFills[0]!.symbol
  const basePos = native.portfolio.brokerState.positions.find((p) => p.symbol === baseSymbol)!
  const baseFill = native.portfolio.entryFills[0]!
  const qtyAtomsBig = BigInt(exitPlan.maximumQuantityAtoms)
  const signedQtyAtomsBig = short ? -qtyAtomsBig : qtyAtomsBig
  const entryMicros = short
    ? BigInt(exitPlan.levels.minimumEntryPriceMicros)
    : BigInt(exitPlan.levels.maximumEntryPriceMicros)
  const priceAtoms = (entryMicros * 1_000n).toString()
  const absCostMicros = ((qtyAtomsBig * entryMicros) / quantityScale).toString()
  const signedCostMicros = short ? `-${absCostMicros}` : absCostMicros
  const positions = [
    {
      ...basePos,
      symbol,
      quantityAtoms: signedQtyAtomsBig.toString(),
      averageEntryPriceMicros: entryMicros.toString(),
      costBasisMicros: signedCostMicros,
      marketPriceMicros: entryMicros.toString(),
      marketValueMicros: signedCostMicros,
      unrealizedPnlMicros: '0',
      observedAt,
    },
  ]
  const absBaseStr = (
    BigInt(basePos.quantityAtoms) < 0n ? -BigInt(basePos.quantityAtoms) : BigInt(basePos.quantityAtoms)
  ).toString()
  const orders = native.portfolio.brokerState.orders
    .map((order) => {
      if (order.symbol !== baseSymbol) return { ...order, observedAt }
      const nextSide = short ? ((order.side === 'BUY' ? 'SELL' : 'BUY') as typeof order.side) : order.side
      const nextFilled = order.filledQuantityAtoms === absBaseStr ? qtyAtomsBig.toString() : order.filledQuantityAtoms
      const minQty = order.status === 'CANCELED' ? BigInt(nextFilled) + quantityScale : BigInt(nextFilled)
      const currentQty = order.quantityAtoms ?? '0'
      const nextQty = BigInt(currentQty) > minQty ? currentQty : minQty.toString()
      return {
        ...order,
        symbol,
        side: nextSide,
        quantityAtoms: nextQty,
        filledQuantityAtoms: nextFilled,
        observedAt,
      }
    })
    .toSorted((a, b) => a.brokerOrderId.localeCompare(b.brokerOrderId))
  const account = { ...native.portfolio.brokerState.account, observedAt }
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account,
      positions,
      positionsObservedAt: observedAt,
      orders,
      ordersObservedAt: observedAt,
      accountingHash: native.portfolio.brokerState.accountingHash,
    }),
  )
  const portfolio = {
    ...native.portfolio,
    brokerState: {
      ...native.portfolio.brokerState,
      account,
      positions,
      positionsObservedAt: observedAt,
      orders,
      ordersObservedAt: observedAt,
      reconciliation: {
        ...native.portfolio.brokerState.reconciliation,
        expectedHash: stateHash,
        observedHash: stateHash,
        reconciledAt: observedAt,
      },
    },
    entryFills: [
      {
        ...baseFill,
        symbol,
        side: short ? ('SELL' as const) : ('BUY' as const),
        quantityAtoms: qtyAtomsBig.toString(),
        priceAtoms,
        feeMicros: '0',
        occurredAt: fillAt,
      },
    ],
    exitPolicy,
  }
  const cycle = nativeJevCycleDraft(protocol, xenonTestSession.calendar, accountId, authorityGenerationHash)
  const pricingQuery = Result.getOrThrow(
    jevPricingQuery(
      { identity: cycle.identity, window: cycle.window },
      protocol,
      xenonTestSession.calendar,
      observedAt,
      [symbol],
      IntradaySnapshotPurpose.Liquidation,
    ),
  )
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...pricingQuery, archiveWatermarks: [] }, { [symbol]: 0 })
  const quotes = raw.quotes.map((q) => ({
    ...q,
    bidPrice,
    askPrice,
    bidSize: 500,
    askSize: 500,
    eventAt: utcInstantFromEpochMillis(Date.parse(observedAt) - 200),
    ingestedAt: utcInstantFromEpochMillis(Date.parse(observedAt) - 100),
  }))
  const { snapshot } = streamingFixtureFromRaw({ ...raw, quotes }, pricingQuery)
  const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
  const holdResult = decideJevPositionHold({
    cycleId: cycle.identity.cycleId,
    sessionDate: cycle.identity.executionSessionDate,
    protocol,
    portfolio,
    observedAt,
    symbol,
    authorityGenerationHash,
    source: { manifest: snapshot.manifest, rows },
  })
  return {
    cycle: { ...cycle, state: 'ACTIVE' as const } as unknown as Parameters<
      typeof prepareJevPositionExitConsultation
    >[0]['cycle'],
    holdResult,
    portfolio,
    snapshot,
    rows,
  }
}

const makeOrbManagementMarketData = (options: {
  readonly protocol: JevProtocol
  readonly symbol: string
  readonly direction: 'LONG' | 'SHORT'
  readonly postFillClose: number
  readonly lateRevisionBar?: { readonly minute: number; readonly high: number; readonly low: number }
  readonly quotePrice: number
  readonly quoteForPurpose?: (purpose: IntradaySnapshotPurpose | undefined) => {
    readonly bidPrice: number
    readonly askPrice: number
    readonly bidSize?: number
    readonly askSize?: number
  }
  readonly onSnapshot?: (
    purpose: IntradaySnapshotPurpose | undefined,
    snapshot: ReturnType<typeof streamingFixtureFromRaw>['snapshot'],
  ) => void
  readonly onLoad?: () => void
}): IntradayMarketDataService => ({
  check: Effect.void,
  verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
  loadSnapshot: (query) =>
    Effect.sync(() => {
      options.onLoad?.()
      const raw = makeIntradayMomentumTestSnapshot(
        options.protocol,
        { ...query, archiveWatermarks: [] },
        { [options.symbol]: 0 },
      )
      const openMs = xenonTestSession.openMs
      const bars = raw.bars.map((bar) => {
        const t = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
        if (t <= 14) {
          const close = t % 2 === 0 ? 100.05 : 99.95
          if (options.lateRevisionBar !== undefined && t === options.lateRevisionBar.minute) {
            return {
              ...bar,
              open: 100.0,
              high: options.lateRevisionBar.high,
              low: options.lateRevisionBar.low,
              close,
              volume: 10_000,
              channel: 'updatedBars' as const,
              ingestedAt: query.observedAt,
            }
          }
          return { ...bar, open: 100.0, high: 100.2, low: 99.8, close, volume: 10_000 }
        }
        if (t <= 16) {
          const close = options.direction === 'LONG' ? 100.8 + (t - 15) * 0.1 : 99.2 - (t - 15) * 0.1
          const open = options.direction === 'LONG' ? close - 0.15 : close + 0.15
          return {
            ...bar,
            open,
            high: Math.max(open, close) + 0.05,
            low: Math.min(open, close) - 0.05,
            close,
            volume: 25_000,
          }
        }
        const close = options.postFillClose
        return { ...bar, open: close, high: close + 0.05, low: close - 0.05, close, volume: 15_000 }
      })
      const quoteOverride = options.quoteForPurpose?.(query.purpose)
      const quotes = raw.quotes.map((q) => ({
        ...q,
        bidPrice: quoteOverride?.bidPrice ?? options.quotePrice - 0.01,
        askPrice: quoteOverride?.askPrice ?? options.quotePrice + 0.01,
        bidSize: quoteOverride?.bidSize ?? 500,
        askSize: quoteOverride?.askSize ?? 500,
        eventAt: utcInstantFromEpochMillis(Date.parse(query.observedAt) - 200),
        ingestedAt: utcInstantFromEpochMillis(Date.parse(query.observedAt) - 100),
      }))
      const snapshot = streamingFixtureFromRaw({ ...raw, bars, quotes }, query).snapshot
      options.onSnapshot?.(query.purpose, snapshot)
      return snapshot
    }),
})

describe('installed strategy setup dispatch via the shared incumbent public workflow', () => {
  test('opening-range breakout remains research-only and absent from incumbent serving policy', () => {
    expect(openingRangeBreakoutRegistration.servingStatus).toBe('RESEARCH_ONLY')
    expect(openingRangeBreakoutRegistration.grantsLiveCapitalAuthority).toBe(false)
    expect(activeStrategyName).toBe('jev')
    expect(incumbentXenonServingPolicy.hasWorkflowSetups).toBe(false)
    expect(incumbentXenonServingPolicy.setupById.has(OPENING_RANGE_BREAKOUT_SETUP_ID)).toBe(false)
  })

  for (const protocolCase of [
    { name: 'v61 (active)', document: activeJevProtocolDocument, expectsBinding: true },
    { name: 'v60 (order-flow)', document: candidateJevProtocolV60OrderFlowDocument, expectsBinding: false },
  ] as const) {
    for (const direction of ['LONG', 'SHORT'] as const) {
      test(`dispatches ${direction} opening-range setup end-to-end on ${protocolCase.name}`, async () => {
        const protocol = Result.getOrThrow(decodeJevProtocol(protocolCase.document))
        const orbSetup = createOpeningRangeBreakoutSetup({
          candidateSymbols: ['AAPL', 'MSFT'],
          protectiveStopBps: 120,
          profitTargetBps: 240,
        })
        const servingPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: false, setup: orbSetup })
        expect(servingPolicy.hasWorkflowSetups).toBe(true)

        const breakingSymbol = 'AAPL'
        const nonBreakingSymbol = 'MSFT'

        // 1. Causal proposal timing: minute 15 (only 1 post-OR bar) produces 0 requests.
        const tooEarly = buildOrbBatchWithCustomObservedAt({
          protocolDocument: protocolCase.document,
          minute: 15,
          direction,
          breakingSymbol,
          observedOffsetMs: 1_000,
          servingPolicy,
        })
        const tooEarlyBatch = Result.getOrThrow(tooEarly.batchResult)
        expect(tooEarlyBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)).toHaveLength(
          0,
        )

        // 2. Minute 16 at 1ms before decision delay is rejected at the causal snapshot boundary (0 requests possible).
        expect(() =>
          buildOrbBatchWithCustomObservedAt({
            protocolDocument: protocolCase.document,
            minute: 16,
            direction,
            breakingSymbol,
            observedOffsetMs: 999,
            servingPolicy,
          }),
        ).toThrow(/archive watermark|decision delay|observation/i)

        // 3. Minute 16 at decision delay requests ONLY the breaking symbol.
        const ready = buildOrbBatchWithCustomObservedAt({
          protocolDocument: protocolCase.document,
          minute: 16,
          direction,
          breakingSymbol,
          observedOffsetMs: 1_000,
          servingPolicy,
        })
        const batch = Result.getOrThrow(ready.batchResult)
        const requested = batch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
        expect(requested.map((c) => c.symbol)).toEqual([breakingSymbol])
        expect(requested.some((c) => c.symbol === nonBreakingSymbol)).toBe(false)

        // Cold reproduction with the same policy reproduces batchId and questionSetHash identically.
        const reproduced = Result.getOrThrow(
          reproduceJevTradingSignalBatch(ready.fixture.observation.payload, batch.plan, { servingPolicy }),
        )
        expect(reproduced.batchId).toBe(batch.plan.batchId)
        expect(reproduced.questionSetHash).toBe(batch.plan.questionSetHash)

        // Cold reproduction with incumbentXenonServingPolicy fails closed.
        const coldWithoutOrb = reproduceJevTradingSignalBatch(ready.fixture.observation.payload, batch.plan, {
          servingPolicy: incumbentXenonServingPolicy,
        })
        expect(Result.isFailure(coldWithoutOrb)).toBe(true)

        // 4. Real Jev wire dispatch through makeJevDispatch + evaluateAdmittedJevBatch + JevClientLive.
        const approveRun = await dispatchAndEvaluateEntry({ batch, servingPolicy, entryMode: 'APPROVE' })
        expect(approveRun.capturedWire).toHaveLength(1)
        const entryQuestions = Object.keys(approveRun.capturedWire[0]!['questions'] as Record<string, unknown>).sort()
        expect(entryQuestions).toEqual([
          'orb_breakout_structure',
          'orb_directional_conviction',
          'orb_evidence_identifiable',
          'orb_false_breakout_risk',
        ])
        const entryWireState = approveRun.capturedWire[0]!['state'] as Record<string, unknown>
        const entryWireAssets = approveRun.capturedWire[0]!['assets'] as Record<string, Record<string, unknown>>
        expect(typeof entryWireState['chart']).toBe('string')
        expect(entryWireState['chart']).toMatch(/^bayn_chart_image_[0-9a-f]{64}$/)
        expect(entryWireAssets?.[entryWireState['chart'] as string]?.['format']).toBe('png')
        expect(entryWireState['vwap']).toBeDefined()
        expect(entryWireState['order_flow']).toEqual(
          expect.objectContaining({
            availability: 'UNAVAILABLE',
            trade_side_imbalance: 'UNAVAILABLE',
            quote_depth_availability: 'available',
            candle_close_location_proxy: expect.any(String),
          }),
        )
        expect('bar_imbalance' in (entryWireState['order_flow'] as Record<string, unknown>)).toBe(false)
        expect(entryWireState['rvol']).toBeDefined()
        expect(entryWireState['opening_range']).toBeDefined()

        const decisionEvidence = Result.getOrThrow(
          prepareJevDecisionEvidence(batch, approveRun.evaluated.result!, batch.plan.observedAt),
        )
        const entryTarget = Result.getOrThrow(decideJevEntry(decisionEvidence, { servingPolicy }))
        expect(entryTarget.schemaVersion).toBe('bayn.jev-entry-target.v7')
        expect(entryTarget.selectedSymbols).toEqual([breakingSymbol])
        const exitPlan = entryTarget.exitPolicy.plans[breakingSymbol]!
        expect(exitPlan).toBeDefined()
        expect(isShortExitPlan(exitPlan)).toBe(direction === 'SHORT')
        expect(exitPlan.levels.source.setup).toBe('SETUP_POLICY')
        if (exitPlan.levels.source.setup === 'SETUP_POLICY') {
          expect(exitPlan.levels.source.setupId).toBe(OPENING_RANGE_BREAKOUT_SETUP_ID)
          expect(exitPlan.levels.source.setupVersionHash).toBe(orbSetup.ref.versionHash)
          expect(exitPlan.levels.source.state?.['frozenRange']).toBeDefined()
        }
        if (protocolCase.expectsBinding) {
          const setupCandidate =
            requested[0]!.status === JevCandidatePlanStatus.Requested
              ? (requested[0]!.request.request.numericalState['setupCandidate'] as
                  | {
                      readonly setupBinding?: {
                        readonly compiledServingPolicyHash?: string
                        readonly builderRevision?: string
                      }
                    }
                  | undefined)
              : undefined
          const expectedOrbRevision = verifiedSetupBuilderRevisionForSetup(orbSetup)
          expect(setupCandidate?.setupBinding?.compiledServingPolicyHash).toBe(servingPolicy.policyVersionHash)
          expect(setupCandidate?.setupBinding?.builderRevision).toBe(expectedOrbRevision)
          expect(setupCandidate?.setupBinding?.builderRevision).not.toBe(orbSetup.ref.behaviorHash)
          const planBinding =
            'setupBinding' in exitPlan
              ? (exitPlan as { readonly setupBinding?: { readonly builderRevision?: string } }).setupBinding
              : undefined
          expect(planBinding?.builderRevision).toBe(expectedOrbRevision)
        }

        // 5. Jev ABSTAIN / VETO rejects the candidate cleanly.
        for (const rejectMode of ['ABSTAIN', 'VETO'] as const) {
          const rejectedRun = await dispatchAndEvaluateEntry({ batch, servingPolicy, entryMode: rejectMode })
          const rejectedEvidence = Result.getOrThrow(
            prepareJevDecisionEvidence(batch, rejectedRun.evaluated.result!, batch.plan.observedAt),
          )
          const rejectedTarget = Result.getOrThrow(decideJevEntry(rejectedEvidence, { servingPolicy }))
          expect(rejectedTarget.selectedSymbols).toEqual([])
          expect(rejectedTarget.entryPlanRejections[breakingSymbol]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
        }

        // 6. Post-entry management & exit verification from the funded exitPlan.
        const fillAt = xenonTestSession.at(17, 2_000)
        const fillPrice = direction === 'LONG' ? 100.9 : 99.1
        const holdBeforeFirstMin = buildManagedHoldFromEntryTarget({
          protocolDocument: protocolCase.document,
          protocol,
          symbol: breakingSymbol,
          exitPolicy: entryTarget.exitPolicy,
          exitPlan,
          fillAt,
          observedAt: xenonTestSession.at(18, 1_000),
          fillPrice,
          bidPrice: fillPrice - 0.01,
          askPrice: fillPrice + 0.01,
        })
        const holdPosition = Result.getOrThrow(holdBeforeFirstMin.holdResult)
        expect(holdPosition.validUntil > holdPosition.evidence.observedAt).toBe(true)

        const outsidePrice = direction === 'LONG' ? 101.0 : 99.0
        const insidePrice = 100.0
        const earlyStore = makeInMemoryAdviceStore()
        const earlyHttp = makeMockHttpClientLayer(() => Response.json(makeOrbExitWirePayload('EXIT')))
        const earlyLayer = Layer.mergeAll(
          Logger.layer([]),
          JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(earlyHttp.layer)),
          Layer.succeed(JevExitAdviceStore, earlyStore.store),
        )
        const earlyMarketData = makeOrbManagementMarketData({
          protocol,
          symbol: breakingSymbol,
          direction,
          postFillClose: insidePrice,
          quotePrice: insidePrice,
        })
        const earlyConsult = await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(xenonTestSession.at(18, 1_000)))
            return yield* prepareJevPositionExitConsultation({
              hold: holdPosition,
              cycle: holdBeforeFirstMin.cycle,
              calendar: xenonTestSession.calendar,
              marketData: earlyMarketData,
              loadContextSnapshot: makeJevExitContextLoader(earlyMarketData),
              beforeMs: Date.parse(xenonTestSession.at(40, 0)),
              servingPolicy,
            })
          }).pipe(Effect.provide(earlyLayer), Effect.provide(TestClock.layer())),
        )
        expect(earlyConsult).toBeUndefined()
        expect(earlyHttp.captured).toHaveLength(0)

        // Post-fill bar outside frozen range (even with a late updatedBars revision trying to widen OR).
        const checkpoint1At = xenonTestSession.at(19, 1_000)
        const holdOutside = buildManagedHoldFromEntryTarget({
          protocolDocument: protocolCase.document,
          protocol,
          symbol: breakingSymbol,
          exitPolicy: entryTarget.exitPolicy,
          exitPlan,
          fillAt,
          observedAt: checkpoint1At,
          fillPrice,
          bidPrice: outsidePrice - 0.01,
          askPrice: outsidePrice + 0.01,
        })
        const outsideHold = Result.getOrThrow(holdOutside.holdResult) as JevPositionHold
        const outsideHttp = makeMockHttpClientLayer(() => Response.json(makeOrbExitWirePayload('EXIT')))
        const outsideLayer = Layer.mergeAll(
          Logger.layer([]),
          JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(outsideHttp.layer)),
          Layer.succeed(JevExitAdviceStore, makeInMemoryAdviceStore().store),
        )
        let outsideContextLoads = 0
        const outsideMarketData = makeOrbManagementMarketData({
          protocol,
          symbol: breakingSymbol,
          direction,
          postFillClose: outsidePrice,
          lateRevisionBar: { minute: 5, high: 105.0, low: 95.0 },
          quotePrice: outsidePrice,
          onLoad: () => {
            outsideContextLoads += 1
          },
        })
        const outsideConsult = await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(checkpoint1At))
            return yield* prepareJevPositionExitConsultation({
              hold: outsideHold,
              cycle: holdOutside.cycle,
              calendar: xenonTestSession.calendar,
              marketData: outsideMarketData,
              loadContextSnapshot: makeJevExitContextLoader(outsideMarketData),
              beforeMs: Date.parse(xenonTestSession.at(40, 0)),
              servingPolicy,
            })
          }).pipe(Effect.provide(outsideLayer), Effect.provide(TestClock.layer())),
        )
        expect(outsideContextLoads).toBe(1)
        expect(outsideConsult).toBeUndefined()
        expect(outsideHttp.captured).toHaveLength(0)

        // Inside frozen range: Jev HOLD records HOLD and returns undefined.
        const holdInside = buildManagedHoldFromEntryTarget({
          protocolDocument: protocolCase.document,
          protocol,
          symbol: breakingSymbol,
          exitPolicy: entryTarget.exitPolicy,
          exitPlan,
          fillAt,
          observedAt: checkpoint1At,
          fillPrice,
          bidPrice: insidePrice - 0.01,
          askPrice: insidePrice + 0.01,
        })
        const insideHold = Result.getOrThrow(holdInside.holdResult) as JevPositionHold
        const holdStore = makeInMemoryAdviceStore()
        const holdHttp = makeMockHttpClientLayer(() => Response.json(makeOrbExitWirePayload('HOLD')))
        const holdLayer = Layer.mergeAll(
          Logger.layer([]),
          JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(holdHttp.layer)),
          Layer.succeed(JevExitAdviceStore, holdStore.store),
        )
        const holdMarketData = makeOrbManagementMarketData({
          protocol,
          symbol: breakingSymbol,
          direction,
          postFillClose: insidePrice,
          quotePrice: insidePrice,
        })
        const holdOutcome = await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(checkpoint1At))
            const prepared = yield* prepareJevPositionExitConsultation({
              hold: insideHold,
              cycle: holdInside.cycle,
              calendar: xenonTestSession.calendar,
              marketData: holdMarketData,
              loadContextSnapshot: makeJevExitContextLoader(holdMarketData),
              beforeMs: Date.parse(xenonTestSession.at(40, 0)),
              servingPolicy,
            })
            expect(prepared).toBeDefined()
            return yield* executeJevPositionExitConsultation(prepared!)
          }).pipe(Effect.provide(holdLayer), Effect.provide(TestClock.layer())),
        )
        expect(holdOutcome).toBeUndefined()
        expect(holdHttp.captured).toHaveLength(1)
        expect(Object.keys(holdHttp.captured[0]!['questions'] as Record<string, unknown>).sort()).toEqual([
          'orb_exit_evidence_identifiable',
          'orb_range_failure_confirmed',
          'orb_reentry_posture',
        ])
        const manageWireState = holdHttp.captured[0]!['state'] as Record<string, unknown>
        const manageWireAssets = holdHttp.captured[0]!['assets'] as Record<string, Record<string, unknown>>
        expect(typeof manageWireState['chart']).toBe('string')
        expect(manageWireState['chart']).toMatch(/^bayn_chart_image_[0-9a-f]{64}$/)
        expect(manageWireAssets?.[manageWireState['chart'] as string]?.['format']).toBe('png')
        expect(manageWireState['vwap']).toBeDefined()
        expect(manageWireState['order_flow']).toEqual(
          expect.objectContaining({
            availability: 'UNAVAILABLE',
            trade_side_imbalance: 'UNAVAILABLE',
            quote_depth_availability: 'available',
            candle_close_location_proxy: expect.any(String),
          }),
        )
        expect('bar_imbalance' in (manageWireState['order_flow'] as Record<string, unknown>)).toBe(false)
        expect(manageWireState['rvol']).toBeDefined()
        expect(manageWireState['opening_range']).toBeDefined()
        expect(holdStore.recorded[0]?.action).toBe('HOLD')

        // Inside frozen range: Jev EXIT produces a real JevExitTarget reproducible cold via decideJevExit.
        const exitStore = makeInMemoryAdviceStore()
        const exitHttp = makeMockHttpClientLayer(() => Response.json(makeOrbExitWirePayload('EXIT')))
        const exitLayer = Layer.mergeAll(
          Logger.layer([]),
          JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(exitHttp.layer)),
          Layer.succeed(JevExitAdviceStore, exitStore.store),
        )
        const exitMarketData = makeOrbManagementMarketData({
          protocol,
          symbol: breakingSymbol,
          direction,
          postFillClose: insidePrice,
          quotePrice: insidePrice,
        })
        const exitTarget = await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(checkpoint1At))
            const prepared = yield* prepareJevPositionExitConsultation({
              hold: insideHold,
              cycle: holdInside.cycle,
              calendar: xenonTestSession.calendar,
              marketData: exitMarketData,
              loadContextSnapshot: makeJevExitContextLoader(exitMarketData),
              beforeMs: Date.parse(xenonTestSession.at(40, 0)),
              servingPolicy,
            })
            expect(prepared).toBeDefined()
            return yield* executeJevPositionExitConsultation(prepared!)
          }).pipe(Effect.provide(exitLayer), Effect.provide(TestClock.layer())),
        )
        expect(exitTarget).toBeDefined()
        expect(exitTarget!.schemaVersion).toBe('bayn.jev-exit-target.v5')
        expect(exitTarget!.reason).toBe(JevExitReason.JevExitAdvice)
        expect(exitTarget!.targetWeights[breakingSymbol]).toBe(0)
        expect(exitStore.recorded[0]?.action).toBe('EXIT')

        // Omitted stopPriceMicros in entrySource.state omits chart/legend/assets on the wire without inventing a stop,
        // while preserving legitimate ORB management (HOLD and EXIT) and structured evidence.
        expect(exitPlan.levels.source.setup).toBe('SETUP_POLICY')
        if (exitPlan.levels.source.setup === 'SETUP_POLICY') {
          expect(exitPlan.levels.source.state).toBeDefined()
        }
        if (exitPlan.levels.source.setup === 'SETUP_POLICY' && exitPlan.levels.source.state !== undefined) {
          const {
            stopPriceMicros: _omittedStopMicros,
            stopDistanceBps: _omittedStopBps,
            ...stateWithoutStop
          } = exitPlan.levels.source.state as Record<string, unknown>
          const exitPlanWithoutStop = {
            ...exitPlan,
            levels: {
              ...exitPlan.levels,
              source: {
                ...exitPlan.levels.source,
                state: stateWithoutStop as Record<string, Schema.Json>,
              },
            },
          } as FundedEntryExitPlan
          const holdWithoutStop = buildManagedHoldFromEntryTarget({
            protocolDocument: protocolCase.document,
            protocol,
            symbol: breakingSymbol,
            exitPolicy: {
              ...entryTarget.exitPolicy,
              plans: { ...entryTarget.exitPolicy.plans, [breakingSymbol]: exitPlanWithoutStop },
            } as typeof entryTarget.exitPolicy,
            exitPlan: exitPlanWithoutStop,
            fillAt,
            observedAt: checkpoint1At,
            fillPrice,
            bidPrice: insidePrice - 0.01,
            askPrice: insidePrice + 0.01,
          })
          const insideHoldWithoutStop = Result.getOrThrow(holdWithoutStop.holdResult) as JevPositionHold
          for (const wireMode of ['HOLD', 'EXIT'] as const) {
            const noStopStore = makeInMemoryAdviceStore()
            const noStopHttp = makeMockHttpClientLayer(() => Response.json(makeOrbExitWirePayload(wireMode)))
            const noStopLayer = Layer.mergeAll(
              Logger.layer([]),
              JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(noStopHttp.layer)),
              Layer.succeed(JevExitAdviceStore, noStopStore.store),
            )
            const noStopMarketData = makeOrbManagementMarketData({
              protocol,
              symbol: breakingSymbol,
              direction,
              postFillClose: insidePrice,
              quotePrice: insidePrice,
            })
            const noStopOutcome = await Effect.runPromise(
              Effect.gen(function* () {
                yield* TestClock.setTime(Date.parse(checkpoint1At))
                const prepared = yield* prepareJevPositionExitConsultation({
                  hold: insideHoldWithoutStop,
                  cycle: holdWithoutStop.cycle,
                  calendar: xenonTestSession.calendar,
                  marketData: noStopMarketData,
                  loadContextSnapshot: makeJevExitContextLoader(noStopMarketData),
                  beforeMs: Date.parse(xenonTestSession.at(40, 0)),
                  servingPolicy,
                })
                expect(prepared).toBeDefined()
                return yield* executeJevPositionExitConsultation(prepared!)
              }).pipe(Effect.provide(noStopLayer), Effect.provide(TestClock.layer())),
            )
            expect(noStopHttp.captured).toHaveLength(1)
            const noStopWire = noStopHttp.captured[0]!
            const noStopWireState = noStopWire['state'] as Record<string, unknown>
            expect(noStopWireState['chart']).toBe('UNAVAILABLE')
            expect('legend' in noStopWireState).toBe(false)
            expect(noStopWire['assets']).toBeUndefined()
            expect(noStopWireState['vwap']).toBeDefined()
            expect(noStopWireState['order_flow']).toEqual(
              expect.objectContaining({
                availability: 'UNAVAILABLE',
                trade_side_imbalance: 'UNAVAILABLE',
                quote_depth_availability: 'available',
                candle_close_location_proxy: expect.any(String),
              }),
            )
            expect('bar_imbalance' in (noStopWireState['order_flow'] as Record<string, unknown>)).toBe(false)
            expect(noStopWireState['rvol']).toBeDefined()
            expect(noStopWireState['opening_range']).toBeDefined()
            expect(noStopStore.recorded[0]?.action).toBe(wireMode)
            if (wireMode === 'HOLD') {
              expect(noStopOutcome).toBeUndefined()
            } else {
              expect(noStopOutcome).toBeDefined()
              expect(noStopOutcome!.targetWeights[breakingSymbol]).toBe(0)
            }
          }
        }

        const coldExit = Result.getOrThrow(decideJevExit(exitTarget!.evidence, { servingPolicy }))
        expect(coldExit.reason).toBe(JevExitReason.JevExitAdvice)
        expect(coldExit.targetWeights[breakingSymbol]).toBe(0)

        // Execution validation boundaries accept the ORB exit target ONLY with the active servingPolicy.
        const coldTargetJson = JSON.parse(JSON.stringify(exitTarget!))
        const orbExitTargetSchema = makeJevExitTargetSchema({ servingPolicy })
        expect(Result.isSuccess(Schema.decodeUnknownResult(orbExitTargetSchema)(coldTargetJson))).toBe(true)
        expect(Result.isFailure(Schema.decodeUnknownResult(JevExitTargetSchema)(coldTargetJson))).toBe(true)

        const ownedPortfolio = Result.getOrThrow(decodeJevPortfolio(exitTarget!.evidence.portfolio))
        const ownedExitTarget = {
          ...exitTarget!,
          evidence: {
            ...exitTarget!.evidence,
            portfolio: ownedPortfolio,
          },
        }
        const ownedVerified = verifyOwnedJevExitTarget(ownedExitTarget, { servingPolicy })
        expect(ownedVerified).toBeDefined()
        // Warm cache slot MUST NOT leak across policies.
        expect(verifyOwnedJevExitTarget(ownedVerified!.target)).toBeUndefined()
        expect(Result.isFailure(verifyJevExitTargetOnce(ownedVerified!.target))).toBe(true)

        const onceVerified = verifyJevExitTargetOnce(coldTargetJson, { servingPolicy })
        expect(Result.isSuccess(onceVerified)).toBe(true)
        expect(Result.isFailure(verifyJevExitTargetOnce(coldTargetJson))).toBe(true)
        expect(Result.isSuccess(verifyJevExitTargetOnce(exitTarget!, { servingPolicy }))).toBe(true)
        expect(Result.isFailure(verifyJevExitTargetOnce(exitTarget!))).toBe(true)

        // Full constructExecutionDecision + decodeExecutionDecisionDocument round-trip for the ORB exit target.
        const exitAccountId = insideHold.evidence.portfolio.brokerState.account.accountId
        const exitRiskPolicy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(exitAccountId, protocol.universe))
        const exitPolicyHash = Result.getOrThrow(canonicalHashV1Result(exitRiskPolicy))
        const closeDecisionHash = Result.getOrThrow(canonicalHashV1Result(exitTarget!))
        const exitSnapshotQuery = Result.getOrThrow(
          jevPricingQuery(
            holdInside.cycle,
            protocol,
            xenonTestSession.calendar,
            exitTarget!.observedAt,
            [breakingSymbol],
            IntradaySnapshotPurpose.Liquidation,
          ),
        )
        const exitRaw = makeIntradayMomentumTestSnapshot(
          protocol,
          { ...exitSnapshotQuery, archiveWatermarks: [] },
          { [breakingSymbol]: 0 },
        )
        const exitQuotes = exitRaw.quotes.map((q) => ({
          ...q,
          bidPrice: insidePrice - 0.01,
          askPrice: insidePrice + 0.01,
          bidSize: 500,
          askSize: 500,
          eventAt: utcInstantFromEpochMillis(Date.parse(exitTarget!.observedAt) - 200),
          ingestedAt: utcInstantFromEpochMillis(Date.parse(exitTarget!.observedAt) - 100),
        }))
        const exitSnapshot = streamingFixtureFromRaw({ ...exitRaw, quotes: exitQuotes }, exitSnapshotQuery).snapshot
        const exitBinding = Result.getOrThrow(executionMarketDataBinding(exitSnapshot))
        const exitRows = Result.getOrThrow(persistIntradayRecordRows(exitSnapshot))
        const exitBrokerState = insideHold.evidence.portfolio.brokerState
        const exitSide = direction === 'LONG' ? 'LONG' : 'SHORT'
        const exitQtyAtoms = exitTarget!.evidence.portfolio.brokerState.positions.find(
          (p) => p.symbol === breakingSymbol,
        )!.quantityAtoms
        const absExitQtyAtoms = (BigInt(exitQtyAtoms) < 0n ? -BigInt(exitQtyAtoms) : BigInt(exitQtyAtoms)).toString()
        const exitQuotePrices = Result.getOrThrow(
          adverseClosingQuotePrices(exitSnapshot, [breakingSymbol], {
            positionSides: { [breakingSymbol]: exitSide },
          }),
        )
        const exitRefPrices = Result.getOrThrow(
          intradayReferencePrices(holdInside.cycle.identity.executionSessionDate, exitBinding, {
            priceMicros: exitQuotePrices.askPriceMicros,
            bidPriceMicros: exitQuotePrices.bidPriceMicros,
            askPriceMicros: exitQuotePrices.askPriceMicros,
          }),
        )
        const exitCycle = { ...makeInitialCycle(holdInside.cycle, exitTarget!.observedAt), state: CycleState.Active }
        const exitExecutionSession = Result.getOrThrow(
          bindCycleExecutionSession({
            cycle: exitCycle,
            executionSessionDate: exitCycle.identity.executionSessionDate,
            planningBrokerState: {
              observedAt: exitBrokerState.account.observedAt,
              contentHash: exitBrokerState.reconciliation.contentHash,
            },
            calendar: xenonTestSession.calendar,
            executionModel: protocol.executionModel,
          }),
        )
        const exitPlannerInput = {
          schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
          strategyName: holdInside.cycle.identity.strategyName,
          cycleId: holdInside.cycle.identity.cycleId,
          decisionHash: closeDecisionHash,
          policyHash: exitPolicyHash,
          accountId: exitAccountId,
          signalDate: holdInside.cycle.identity.executionSessionDate,
          targetWeights: exitTarget!.targetWeights,
          brokerState: exitBrokerState,
          referencePrices: exitRefPrices,
          precision: {
            quantityIncrementAtoms: '1',
            priceIncrementMicros: protocol.executionModel.precision.priceIncrementMicros,
            minimumBuyNotionalMicros: protocol.executionModel.precision.minimumBuyNotionalMicros,
          },
          allocationCapitalMicros: '0',
          executionTerms: {
            executionPurpose: 'forced-close' as const,
            orderType: OrderType.Limit as const,
            timeInForce: TimeInForce.Day as const,
            priceReference: 'verified-adverse-quote-boundary' as const,
            snapshotId: exitBinding.snapshotId,
            snapshotContentHash: exitBinding.contentHash,
            maximumBuyQuantityAtoms: { [breakingSymbol]: direction === 'LONG' ? '0' : absExitQtyAtoms },
            maximumSellQuantityAtoms: { [breakingSymbol]: direction === 'LONG' ? absExitQtyAtoms : '0' },
          },
          maximumInputAgeMs: exitRiskPolicy.maxBrokerStateAgeMs,
          submissionCutoffAt: holdInside.cycle.window.executionCloseAt,
          observedAt: exitTarget!.observedAt,
        }
        const exitTargetPlan = Result.getOrThrow(planTargets(exitPlannerInput))
        const exitAuthorityObservation = {
          authority: {
            schemaVersion: legacyAuthorityStateSchemaVersion,
            generationHash: authorityGenerationHash,
            effective: Authority.Execution,
            maximum: Authority.Execution,
            kill: KillState.Clear,
            version: 1,
            updatedAt: exitTarget!.observedAt,
          },
          observedAt: exitTarget!.observedAt,
        }
        const exitReconciliation = {
          brokerState: exitBrokerState,
          riskContext: {
            tradingDate: exitCycle.identity.executionSessionDate,
            authority: null,
            authorityObservedAt: null,
            unknownMutationCount: 0,
            dailyTradedNotionalMicros: '0',
            dayStartEquityMicros: exitBrokerState.account.equityMicros,
            peakEquityMicros: exitBrokerState.account.equityMicros,
          },
        }
        const exitRiskContext = executionRiskContext(exitReconciliation, exitAuthorityObservation)
        const exitRiskInputs = Result.getOrThrow(
          reduceRiskInputs({
            limitSlippageBps: exitRiskPolicy.maxAdverseSlippageBps,
            minimumSellPriceMicros: {},
            maximumBuyPriceMicros: {},
            executionModel: protocol.executionModel,
            reconciliation: exitReconciliation,
            authorityObservation: exitAuthorityObservation,
            executionSession: exitExecutionSession,
            targetPlan: exitTargetPlan,
            snapshotContentHash: exitBinding.contentHash,
            executionMarketData: exitBinding,
            evaluatedAt: exitTarget!.observedAt,
            closeOnlyExpiresAt: holdInside.cycle.window.executionCloseAt,
          }),
        )
        const executionDecisionInput: ExecutionDecisionInput = {
          cycle: exitCycle,
          snapshot: {
            snapshotId: exitSnapshot.manifest.snapshotId,
            contentHash: exitSnapshot.manifest.contentHash,
            finalizedAt: exitSnapshot.manifest.observedAt,
          },
          compiledDecision: exitTarget!,
          executionMarketData: exitBinding,
          decisionMarketDataRows: exitRows,
          executionMarketDataRows: exitRows,
          plannerInput: exitPlannerInput,
          targetPlan: exitTargetPlan,
          policy: exitRiskPolicy,
          closeLimitSlippageBps: exitRiskPolicy.maxAdverseSlippageBps,
          riskInputs: exitRiskInputs,
          authorityGenerationHash,
          riskContext: exitRiskContext,
          executionSession: exitExecutionSession,
          submissionCutoffAt: exitCycle.window.executionCloseAt,
        }
        const constructedExitDoc = await Effect.runPromise(
          constructExecutionDecision(executionDecisionInput, { servingPolicy }),
        )
        expect(constructedExitDoc.dispatchable).toBe(true)
        expect(constructedExitDoc.bindings.strategyDecisionHash).toBe(closeDecisionHash)
        expect(constructedExitDoc.targetPlan.intentTargets[0]?.side).toBe(
          direction === 'LONG' ? OrderSide.Sell : OrderSide.Buy,
        )
        // Omitting servingPolicy fails closed at constructExecutionDecision and decodeExecutionDecisionDocument (both warm & cold).
        const constructedWithoutPolicy = await Effect.runPromise(
          Effect.result(constructExecutionDecision(executionDecisionInput)),
        )
        expect(Result.isFailure(constructedWithoutPolicy)).toBe(true)
        const coldExitDocJson = JSON.parse(JSON.stringify(constructedExitDoc))
        expect(Result.isSuccess(decodeExecutionDecisionDocument(coldExitDocJson, { servingPolicy }))).toBe(true)
        expect(Result.isSuccess(decodeCycleDecisionDocument(coldExitDocJson, { servingPolicy }))).toBe(true)
        expect(Result.isFailure(decodeExecutionDecisionDocument(coldExitDocJson))).toBe(true)
        expect(Result.isFailure(decodeExecutionDecisionDocument(constructedExitDoc))).toBe(true)
        expect(Result.isFailure(decodeCycleDecisionDocument(coldExitDocJson))).toBe(true)
        expect(Result.isFailure(decodeCycleDecisionDocument(constructedExitDoc))).toBe(true)

        // Removing ORB from the serving policy makes it disappear with zero hot-path overhead.
        const policyWithoutOrb = compileServingPolicy([...incumbentXenonServingPolicy.setups], {
          requiredTags: XENON_ORDER_TAGS,
        })
        expect(policyWithoutOrb.hasWorkflowSetups).toBe(false)
        expect(policyWithoutOrb.policyVersionHash).toBe(incumbentXenonServingPolicy.policyVersionHash)

        const coldExitWithoutOrb = decideJevExit(exitTarget!.evidence, { servingPolicy: policyWithoutOrb })
        expect(Result.isFailure(coldExitWithoutOrb)).toBe(true)
        expect(
          Result.isFailure(
            Schema.decodeUnknownResult(makeJevExitTargetSchema({ servingPolicy: policyWithoutOrb }))(coldTargetJson),
          ),
        ).toBe(true)
        expect(verifyOwnedJevExitTarget(ownedVerified!.target, { servingPolicy: policyWithoutOrb })).toBeUndefined()
        expect(
          Result.isFailure(verifyJevExitTargetOnce(ownedVerified!.target, { servingPolicy: policyWithoutOrb })),
        ).toBe(true)
        expect(
          Result.isFailure(decodeExecutionDecisionDocument(coldExitDocJson, { servingPolicy: policyWithoutOrb })),
        ).toBe(true)
        expect(
          Result.isFailure(decodeExecutionDecisionDocument(constructedExitDoc, { servingPolicy: policyWithoutOrb })),
        ).toBe(true)
        expect(
          Result.isFailure(decodeCycleDecisionDocument(coldExitDocJson, { servingPolicy: policyWithoutOrb })),
        ).toBe(true)
        expect(
          Result.isFailure(decodeCycleDecisionDocument(constructedExitDoc, { servingPolicy: policyWithoutOrb })),
        ).toBe(true)
        const tamperedTarget = structuredClone(coldTargetJson)
        tamperedTarget.evidence.trigger.advice.setupId = 'wrong-setup'
        expect(Result.isFailure(verifyJevExitTargetOnce(tamperedTarget, { servingPolicy }))).toBe(true)

        const removedStore = makeInMemoryAdviceStore()
        let removedContextLoads = 0
        const removedHttp = makeMockHttpClientLayer(() => Response.json(makeOrbExitWirePayload('EXIT')))
        const removedLayer = Layer.mergeAll(
          Logger.layer([]),
          JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(removedHttp.layer)),
          Layer.succeed(JevExitAdviceStore, removedStore.store),
        )
        const removedMarketData = makeOrbManagementMarketData({
          protocol,
          symbol: breakingSymbol,
          direction,
          postFillClose: insidePrice,
          quotePrice: insidePrice,
          onLoad: () => {
            removedContextLoads += 1
          },
        })
        const removedConsult = await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(checkpoint1At))
            return yield* prepareJevPositionExitConsultation({
              hold: insideHold,
              cycle: holdInside.cycle,
              calendar: xenonTestSession.calendar,
              marketData: removedMarketData,
              loadContextSnapshot: makeJevExitContextLoader(removedMarketData),
              beforeMs: Date.parse(xenonTestSession.at(40, 0)),
              servingPolicy: policyWithoutOrb,
            })
          }).pipe(Effect.provide(removedLayer), Effect.provide(TestClock.layer())),
        )
        expect(removedConsult).toBeUndefined()
        expect(removedStore.historyReads).toBe(0)
        expect(removedContextLoads).toBe(0)
        expect(removedHttp.captured).toHaveLength(0)

        // Jev HTTP 503 fails closed to HOLD without breaking mandatory exits.
        const failStore = makeInMemoryAdviceStore()
        const failHttp = makeMockHttpClientLayer(
          () => new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 }),
        )
        const failLayer = Layer.mergeAll(
          Logger.layer([]),
          JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(failHttp.layer)),
          Layer.succeed(JevExitAdviceStore, failStore.store),
        )
        const failMarketData = makeOrbManagementMarketData({
          protocol,
          symbol: breakingSymbol,
          direction,
          postFillClose: insidePrice,
          quotePrice: insidePrice,
        })
        const failOutcome = await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(checkpoint1At))
            const prepared = yield* prepareJevPositionExitConsultation({
              hold: insideHold,
              cycle: holdInside.cycle,
              calendar: xenonTestSession.calendar,
              marketData: failMarketData,
              loadContextSnapshot: makeJevExitContextLoader(failMarketData),
              beforeMs: Date.parse(xenonTestSession.at(40, 0)),
              servingPolicy,
            })
            expect(prepared).toBeDefined()
            return yield* executeJevPositionExitConsultation(prepared!)
          }).pipe(Effect.provide(failLayer), Effect.provide(TestClock.layer())),
        )
        expect(failOutcome).toBeUndefined()
        expect(failStore.recorded[0]?.action).toBe('HOLD')

        // Mandatory ProtectiveStop and MaximumHold exits work independently without Jev.
        const stopTriggerPrice =
          direction === 'LONG'
            ? Number(exitPlan.levels.stopPriceMicros) / 1_000_000 - 0.1
            : Number(exitPlan.levels.stopPriceMicros) / 1_000_000 + 0.1
        const stopHold = buildManagedHoldFromEntryTarget({
          protocolDocument: protocolCase.document,
          protocol,
          symbol: breakingSymbol,
          exitPolicy: entryTarget.exitPolicy,
          exitPlan,
          fillAt,
          observedAt: checkpoint1At,
          fillPrice,
          bidPrice: stopTriggerPrice - 0.01,
          askPrice: stopTriggerPrice + 0.01,
        })
        const stopExit = Result.getOrThrow(
          decideJevExit({
            cycleId: stopHold.cycle.identity.cycleId,
            sessionDate: stopHold.cycle.identity.executionSessionDate,
            protocol,
            portfolio: stopHold.portfolio,
            observedAt: checkpoint1At,
            symbol: breakingSymbol,
            trigger: {
              reason: JevExitReason.ProtectiveStop,
              manifest: stopHold.snapshot.manifest,
              rows: stopHold.rows,
            },
          }),
        )
        expect(stopExit.reason).toBe(JevExitReason.ProtectiveStop)
        expect(stopExit.targetWeights[breakingSymbol]).toBe(0)

        const maxHoldAt = xenonTestSession.at(17 + exitPlan.levels.maximumHoldingMinutes, 5_000)
        const maxHold = buildManagedHoldFromEntryTarget({
          protocolDocument: protocolCase.document,
          protocol,
          symbol: breakingSymbol,
          exitPolicy: entryTarget.exitPolicy,
          exitPlan,
          fillAt,
          observedAt: maxHoldAt,
          fillPrice,
          bidPrice: outsidePrice - 0.01,
          askPrice: outsidePrice + 0.01,
        })
        const maxHoldExit = Result.getOrThrow(
          decideJevExit({
            cycleId: maxHold.cycle.identity.cycleId,
            sessionDate: maxHold.cycle.identity.executionSessionDate,
            protocol,
            portfolio: maxHold.portfolio,
            observedAt: maxHoldAt,
            symbol: breakingSymbol,
            trigger: {
              reason: JevExitReason.MaximumHold,
            },
          }),
        )
        expect(maxHoldExit.reason).toBe(JevExitReason.MaximumHold)
        expect(maxHoldExit.targetWeights[breakingSymbol]).toBe(0)
      })
    }
  }

  test('combined policy prioritizes incumbent on overlap, admits ORB on disjoint symbol, and evaluates once per cut', () => {
    let proposeCalls = 0
    const baseOrb = createOpeningRangeBreakoutSetup({ candidateSymbols: ['AMD', 'MSFT', 'AAPL'] })
    const instrumentedOrb: AnySetupDefinition = {
      ...baseOrb,
      workflow: {
        ...baseOrb.workflow!,
        propose(context) {
          proposeCalls += 1
          return baseOrb.workflow!.propose(context)
        },
      },
    }
    const combinedPolicy = compileServingPolicy<AnySetupDefinition>(
      [...incumbentXenonServingPolicy.setups, instrumentedOrb],
      {
        requiredTags: [...XENON_ORDER_TAGS, ...baseOrb.tags],
        maxAdmittedGroupsPerBatch: 4,
        maxAdmittedLegsPerBatch: 12,
      },
    )
    const fixture = buildOrbFixture({
      protocolDocument: activeJevProtocolDocument,
      minute: 29,
      direction: 'LONG',
      breakingSymbol: 'AAPL',
    })
    const expiresAt = utcInstantFromEpochMillis(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs)
    const batch = Result.getOrThrow(
      prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
        servingPolicy: combinedPolicy,
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(proposeCalls).toBe(1)
    const requestedSymbols = batch.plan.candidates
      .filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
    expect(requestedSymbols).toContain('AAPL')
    const aapl = batch.plan.candidates.find((c) => c.symbol === 'AAPL' && c.status === JevCandidatePlanStatus.Requested)
    expect(
      aapl?.status === JevCandidatePlanStatus.Requested &&
        aapl.request.request.numericalState['setupCandidate'] !== undefined,
    ).toBe(true)
  })

  test('removing ORB restores bit-for-bit incumbent parity and zero ORB proposals', () => {
    const policyWithoutOrb = compileServingPolicy([...incumbentXenonServingPolicy.setups], {
      requiredTags: XENON_ORDER_TAGS,
    })
    expect(policyWithoutOrb.hasWorkflowSetups).toBe(false)
    expect(policyWithoutOrb.policyVersionHash).toBe(incumbentXenonServingPolicy.policyVersionHash)

    // ORB breakout cut produces 0 requests when ORB is removed from the policy.
    const orbCut = buildOrbBatchWithCustomObservedAt({
      protocolDocument: activeJevProtocolDocument,
      minute: 16,
      direction: 'LONG',
      breakingSymbol: 'AAPL',
      observedOffsetMs: 1_000,
      servingPolicy: policyWithoutOrb,
    })
    const orbBatch = Result.getOrThrow(orbCut.batchResult)
    expect(orbBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)).toHaveLength(0)

    // Incumbent fixture produces identical batchId, questionSetHash, and candidates.
    const incumbentFixture = makeObservedEntryFixture()
    const expiresAt = utcInstantFromEpochMillis(
      Date.parse(incumbentFixture.observedAt) + incumbentFixture.protocol.inferenceValidityMs,
    )
    const optionsList: readonly (JevTradingSignalOptions | undefined)[] = [
      undefined,
      { servingPolicy: incumbentXenonServingPolicy },
      { servingPolicy: policyWithoutOrb },
    ]
    const results = optionsList.map((opts) =>
      Result.getOrThrow(prepareJevTradingSignalBatch(incumbentFixture.owned, expiresAt, JevBatchPlanVersion.V8, opts)),
    )
    const baseline = results[0]!
    for (const current of results.slice(1)) {
      expect(current.plan.batchId).toBe(baseline.plan.batchId)
      expect(current.plan.questionSetHash).toBe(baseline.plan.questionSetHash)
      expect(Result.getOrThrow(canonicalHashV1Result(current.plan.candidates))).toBe(
        Result.getOrThrow(canonicalHashV1Result(baseline.plan.candidates)),
      )
    }
    // Keep default setup identity asserted.
    expect(openingRangeBreakoutSetup.ref.setupId).toBe(OPENING_RANGE_BREAKOUT_SETUP_ID)
  })

  test('incumbent setup fails closed with zero I/O in shared management caller when omitted from servingPolicy', async () => {
    const protocol = Result.getOrThrow(decodeJevProtocol(activeJevProtocolDocument))
    const fillAt = xenonTestSession.at(46, 2_000)
    const observedAt = xenonTestSession.at(55, 1_000)
    const native = nativeJevFixture(JevPurpose.Manage, fillAt, 'incumbent-removal-test', activeJevProtocolDocument)
    if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const symbol = native.portfolio.entryFills[0]!.symbol
    const basePlan = native.portfolio.exitPolicy.plans[symbol]!
    const entryPlan: FundedEntryExitPlan = {
      ...basePlan,
      levels: {
        ...basePlan.levels,
        sourceStartAt: xenonTestSession.at(0, 0),
        sourceEndAt: xenonTestSession.at(46, 0),
        maximumHoldingMinutes: 149,
        source: { setup: 'XENON_V2D', tag: 'P2_MID_SEMI', targetBasis: 'PROTECTIVE_BRACKET' },
      },
    } as FundedEntryExitPlan
    const holdBuild = buildManagedHoldFromEntryTarget({
      protocolDocument: activeJevProtocolDocument,
      protocol,
      symbol,
      exitPolicy: {
        ...native.portfolio.exitPolicy,
        maximumHoldingMinutes: 149,
        plans: { [symbol]: entryPlan },
      } as Result.Result.Success<ReturnType<typeof decideJevEntry>>['exitPolicy'],
      exitPlan: entryPlan,
      fillAt,
      observedAt,
      fillPrice: 100,
      bidPrice: 99.9,
      askPrice: 100.1,
    })
    const hold = Result.getOrThrow(holdBuild.holdResult) as JevPositionHold
    const policyWithoutRolling = compileServingPolicy(
      incumbentXenonServingPolicy.setups.filter((setup) => setup.tags?.includes('P2_MID_SEMI') !== true),
      { maxAdmittedGroupsPerBatch: 4, maxAdmittedLegsPerBatch: 12 },
    )
    const store = makeInMemoryAdviceStore()
    let contextLoads = 0
    const http = makeMockHttpClientLayer(() => Response.json(makeOrbExitWirePayload('EXIT')))
    const layer = Layer.mergeAll(
      Logger.layer([]),
      JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(http.layer)),
      Layer.succeed(JevExitAdviceStore, store.store),
    )
    const marketData = makeOrbManagementMarketData({
      protocol,
      symbol,
      direction: 'LONG',
      postFillClose: 99.5,
      quotePrice: 99.5,
      onLoad: () => {
        contextLoads += 1
      },
    })
    const prepared = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(observedAt))
        return yield* prepareJevPositionExitConsultation({
          hold,
          cycle: holdBuild.cycle,
          calendar: xenonTestSession.calendar,
          marketData,
          loadContextSnapshot: makeJevExitContextLoader(marketData),
          beforeMs: Date.parse(xenonTestSession.at(80, 0)),
          servingPolicy: policyWithoutRolling,
        })
      }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
    )
    expect(prepared).toBeUndefined()
    expect(store.historyReads).toBe(0)
    expect(contextLoads).toBe(0)
    expect(http.captured).toHaveLength(0)
  })

  test('combined v61 policy dispatches, verifies, and funds both incumbent and ORB without cross-policy cache leaks', async () => {
    const baseOrb = createOpeningRangeBreakoutSetup({
      candidateSymbols: ['AMD', 'MSFT', 'AAPL'],
      protectiveStopBps: 120,
      profitTargetBps: 240,
    })
    const combinedPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: true, setup: baseOrb })
    const orbOnlyPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: false, setup: baseOrb })
    const fixture = buildOrbFixture({
      protocolDocument: activeJevProtocolDocument,
      minute: 29,
      direction: 'LONG',
      breakingSymbol: 'AAPL',
    })
    const expiresAt = utcInstantFromEpochMillis(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs)
    const batch = Result.getOrThrow(
      prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
        servingPolicy: combinedPolicy,
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    const requested = batch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    const incumbentReq = requested.find((c) => c.request.request.numericalState['xenonCandidate'] !== undefined)
    const orbReq = requested.find((c) => c.request.request.numericalState['setupCandidate'] !== undefined)
    expect(incumbentReq).toBeDefined()
    expect(orbReq).toBeDefined()
    if (incumbentReq === undefined || orbReq === undefined) return

    // Both incumbent and ORB requests carry the combined serving policy hash and verified builder revisions.
    const incumbentBinding = (
      incumbentReq.request.request.numericalState['xenonCandidate'] as {
        readonly setupBinding?: {
          readonly setupId?: string
          readonly compiledServingPolicyHash?: string
          readonly builderRevision?: string
        }
      }
    ).setupBinding
    const orbBinding = (
      orbReq.request.request.numericalState['setupCandidate'] as {
        readonly setupBinding?: {
          readonly compiledServingPolicyHash?: string
          readonly builderRevision?: string
        }
      }
    ).setupBinding
    expect(incumbentBinding?.compiledServingPolicyHash).toBe(combinedPolicy.policyVersionHash)
    expect(incumbentBinding?.builderRevision).toBe(verifiedSetupBuilderRevision(incumbentBinding!.setupId!))
    expect(orbBinding?.compiledServingPolicyHash).toBe(combinedPolicy.policyVersionHash)
    expect(orbBinding?.builderRevision).toBe(verifiedSetupBuilderRevisionForSetup(baseOrb))
    expect(orbBinding?.builderRevision).not.toBe(baseOrb.ref.behaviorHash)

    // Cold and warm decoding/dispatch verification must succeed ONLY under combinedPolicy.
    const coldPlanJson = JSON.parse(JSON.stringify(batch.plan))
    expect(Result.isSuccess(decodeJevBatchPlan(coldPlanJson, combinedPolicy))).toBe(true)
    expect(Result.isFailure(decodeJevBatchPlan(coldPlanJson))).toBe(true)
    expect(Result.isFailure(decodeJevBatchPlan(coldPlanJson, incumbentXenonServingPolicy))).toBe(true)
    expect(Result.isFailure(decodeJevBatchPlan(coldPlanJson, orbOnlyPolicy))).toBe(true)

    for (const candidate of [incumbentReq, orbReq]) {
      const coldReqJson = JSON.parse(JSON.stringify(candidate.request))
      // Warm & cold with combinedPolicy succeed.
      expect(Result.isSuccess(decodeJevEvaluationRequest(candidate.request, combinedPolicy))).toBe(true)
      expect(Result.isSuccess(decodeJevEvaluationRequest(coldReqJson, combinedPolicy))).toBe(true)
      expect(
        Result.isSuccess(
          verifyDeferredXenonDispatch({
            request: coldReqJson,
            claimedAt: batch.plan.observedAt,
            servingPolicy: combinedPolicy,
          }),
        ),
      ).toBe(true)
      expect(
        Result.isSuccess(
          makeJevDispatch({
            request: coldReqJson,
            claimedAt: batch.plan.observedAt,
            servingPolicy: combinedPolicy,
          }),
        ),
      ).toBe(true)
      // Wrong or omitted policy fails closed even on the warm request object!
      expect(Result.isFailure(decodeJevEvaluationRequest(candidate.request))).toBe(true)
      expect(Result.isFailure(decodeJevEvaluationRequest(coldReqJson))).toBe(true)
      expect(Result.isFailure(decodeJevEvaluationRequest(coldReqJson, incumbentXenonServingPolicy))).toBe(true)
      expect(Result.isFailure(decodeJevEvaluationRequest(coldReqJson, orbOnlyPolicy))).toBe(true)
      expect(
        Result.isFailure(
          verifyDeferredXenonDispatch({
            request: candidate.request,
            claimedAt: batch.plan.observedAt,
          }),
        ),
      ).toBe(true)
      expect(
        Result.isFailure(
          makeJevDispatch({
            request: candidate.request,
            claimedAt: batch.plan.observedAt,
          }),
        ),
      ).toBe(true)
    }

    // Full end-to-end dispatch where both incumbent and ORB are approved: single slot enforced, ORB rejected NO_FUNDED_CANDIDATES.
    const bothApproved = await dispatchAndEvaluateEntry({
      batch,
      servingPolicy: combinedPolicy,
      entryMode: 'APPROVE',
    })
    // Verify cold receipt decoding succeeds under combinedPolicy and fails closed under wrong/omitted policy.
    for (const candidate of [incumbentReq, orbReq]) {
      const resolved = bothApproved.evaluated.result!.candidates.find(
        (c) => c.symbol === candidate.symbol && c.status === 'RESOLVED',
      )
      expect(resolved).toBeDefined()
      if (resolved?.status === 'RESOLVED' && resolved.receipt !== null) {
        const coldReq = JSON.parse(JSON.stringify(candidate.request))
        const coldReceipt = JSON.parse(JSON.stringify(resolved.receipt))
        expect(Result.isSuccess(decodeJevEvaluationReceipt(coldReq, coldReceipt, combinedPolicy))).toBe(true)
        expect(Result.isFailure(decodeJevEvaluationReceipt(candidate.request, resolved.receipt))).toBe(true)
        expect(Result.isFailure(decodeJevEvaluationReceipt(coldReq, coldReceipt))).toBe(true)
        expect(Result.isFailure(decodeJevEvaluationReceipt(coldReq, coldReceipt, incumbentXenonServingPolicy))).toBe(
          true,
        )
      }
    }
    const decisionEvidence = Result.getOrThrow(
      prepareJevDecisionEvidence(batch, bothApproved.evaluated.result!, batch.plan.observedAt),
    )
    const entryTarget = Result.getOrThrow(
      decideJevEntry(decisionEvidence, { servingPolicy: combinedPolicy, featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(entryTarget.selectedSymbols).toHaveLength(1)
    expect(entryTarget.selectedSymbols[0]).toBe(incumbentReq.symbol)
    expect(entryTarget.entryPlanRejections[orbReq.symbol]).toBe('NO_FUNDED_CANDIDATES')

    // When incumbent is vetoed/unsupported and ORB is approved, ORB is funded through the shared path.
    const dispatches = batch.plan.candidates.flatMap((entry) =>
      entry.status === JevCandidatePlanStatus.Requested
        ? [
            Result.getOrThrow(
              makeJevDispatch({
                request: entry.request,
                claimedAt: batch.plan.observedAt,
                servingPolicy: combinedPolicy,
              }),
            ),
          ]
        : [],
    )
    const vetoIncumbentHttp = makeMockHttpClientLayer((parsed) => {
      const questions = parsed['questions'] as Record<string, unknown>
      if ('orb_evidence_identifiable' in questions) {
        return Response.json(makeOrbEntryWirePayload(parsed, 'APPROVE'))
      }
      // Make incumbent fail admission by returning low conviction / veto.
      const wire = makeV59Response(decodeXenonWire(parsed))
      return Response.json({
        ...wire,
        answers: Object.fromEntries(
          Object.entries(wire.answers).map(([k, v]) =>
            v.type === 'noul' ? [k, { ...v, noul: k.includes('trap') || k.includes('risk') ? 0.95 : 0.05 }] : [k, v],
          ),
        ),
      })
    })
    const vetoLayer = Layer.mergeAll(
      Logger.layer([]),
      JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(vetoIncumbentHttp.layer)),
      entryInferenceFixtureLayer,
      Layer.succeed(JevEvaluationStore, {
        read: () => Effect.succeed(null),
        abandon: () => Effect.die('Unexpected abandonment'),
        recordAll: () => Effect.succeed(new Map()),
      }),
      Layer.succeed(JevBatchStore, {
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
        begin: () => Effect.die('Already admitted'),
        finish: () => Effect.die('Incomplete batch'),
        complete: (plan, _obs, result) => Effect.succeed({ plan, result }),
      }),
    )
    const orbWinsRun = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(batch.plan.observedAt))
        return yield* evaluateAdmittedJevBatch({ plan: batch.plan, result: null, dispatches }, batch)
      }).pipe(Effect.provide(vetoLayer), Effect.provide(TestClock.layer())),
    )
    const orbWinsEvidence = Result.getOrThrow(
      prepareJevDecisionEvidence(batch, orbWinsRun.result!, batch.plan.observedAt),
    )
    const orbWinsTarget = Result.getOrThrow(
      decideJevEntry(orbWinsEvidence, { servingPolicy: combinedPolicy, featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(orbWinsTarget.selectedSymbols).toEqual([orbReq.symbol])
    expect(orbWinsTarget.exitPolicy.plans[orbReq.symbol]?.levels.source.setup).toBe('SETUP_POLICY')
  })

  test('combined policy rejects admitted ORB candidate when remaining buying power is insufficient', async () => {
    const baseOrb = createOpeningRangeBreakoutSetup({
      candidateSymbols: ['AAPL', 'MSFT'],
      protectiveStopBps: 120,
      profitTargetBps: 240,
    })
    const combinedPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: true, setup: baseOrb })
    const fixture = buildOrbFixture({
      protocolDocument: activeJevProtocolDocument,
      minute: 16,
      direction: 'LONG',
      breakingSymbol: 'AAPL',
    })
    const basePortfolio = fixture.portfolio
    if (basePortfolio.purpose !== JevPurpose.Entry) throw new Error('Expected entry portfolio')
    // Set buying power below one share of AAPL (~$101) while keeping equity funded.
    const tightAccount = {
      ...basePortfolio.brokerState.account,
      buyingPowerMicros: '50000000',
      cashMicros: '50000000',
    }
    const tightHash = Result.getOrThrow(
      reconciledStateHash({
        account: tightAccount,
        positions: basePortfolio.brokerState.positions,
        positionsObservedAt: basePortfolio.brokerState.positionsObservedAt,
        orders: basePortfolio.brokerState.orders,
        ordersObservedAt: basePortfolio.brokerState.ordersObservedAt,
        accountingHash: basePortfolio.brokerState.accountingHash,
      }),
    )
    const tightPortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        ...basePortfolio,
        brokerState: {
          ...basePortfolio.brokerState,
          account: tightAccount,
          reconciliation: {
            ...basePortfolio.brokerState.reconciliation,
            expectedHash: tightHash,
            observedHash: tightHash,
          },
        },
      }),
    )
    const tightObs = Result.getOrThrow(
      makeJevObservation({
        cycleId: fixture.observation.payload.cycleId,
        authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
        portfolio: tightPortfolio,
        protocol: fixture.protocol,
        snapshot: fixture.snapshot,
        ...(fixture.observation.payload.xenonHistory === undefined
          ? {}
          : { xenonHistory: fixture.observation.payload.xenonHistory }),
        ...(fixture.observation.payload.equityShortEligibility === undefined
          ? {}
          : { equityShortEligibility: fixture.observation.payload.equityShortEligibility }),
      }),
    )
    const tightOwned = Result.getOrThrow(ownJevObservation(tightObs.payload))
    const expiresAt = utcInstantFromEpochMillis(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs)
    const tightBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(tightOwned, expiresAt, JevBatchPlanVersion.V8, {
        servingPolicy: combinedPolicy,
      }),
    )
    const orbRequested = tightBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(orbRequested).toEqual([])
    const aaplExcluded = tightBatch.plan.candidates.find((c) => c.symbol === 'AAPL')
    expect(aaplExcluded?.status).toBe(JevCandidatePlanStatus.Excluded)

    // When buying power clears proposal gating but existing held positions consume the shared
    // MEGACAP_TECH cluster cap (2 same-direction positions under v52+ policy), ORB is requested
    // and approved by Jev, then rejected inside decideJevEntry via the shared funding path.
    const heldAt = fixture.observedAt
    const heldAccountId = basePortfolio.brokerState.account.accountId
    const makeHeldLong = (symbol: string, idx: number) => ({
      position: {
        schemaVersion: 'bayn.position.v2' as const,
        accountId: heldAccountId,
        symbol,
        quantityAtoms: '10000000',
        averageEntryPriceMicros: '100000000',
        costBasisMicros: '1000000000',
        marketPriceMicros: '100000000',
        marketValueMicros: '1000000000',
        unrealizedPnlMicros: '0',
        observedAt: heldAt,
      },
      stopOrder: {
        schemaVersion: 'bayn.order.v3' as const,
        accountId: heldAccountId,
        brokerOrderId: `held-stop-${idx}`,
        clientOrderId: `held-stop-client-${idx}`,
        intentId: String(idx).repeat(64),
        symbol,
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: '10000000',
        filledQuantityAtoms: '0',
        limitPriceMicros: '98500000',
        stopPriceMicros: '99000000',
        status: OrderStatus.New,
        observedAt: heldAt,
      },
    })
    const msftHeld = makeHeldLong('MSFT', 1)
    const amznHeld = makeHeldLong('AMZN', 2)
    const clusterPositions = [amznHeld.position, msftHeld.position]
    const clusterOrders = [amznHeld.stopOrder, msftHeld.stopOrder]
    const clusterHash = Result.getOrThrow(
      reconciledStateHash({
        account: basePortfolio.brokerState.account,
        positions: clusterPositions,
        positionsObservedAt: heldAt,
        orders: clusterOrders,
        ordersObservedAt: heldAt,
        accountingHash: basePortfolio.brokerState.accountingHash,
      }),
    )
    const clusterPortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        ...basePortfolio,
        brokerState: {
          ...basePortfolio.brokerState,
          positions: clusterPositions,
          positionsObservedAt: heldAt,
          orders: clusterOrders,
          ordersObservedAt: heldAt,
          reconciliation: {
            ...basePortfolio.brokerState.reconciliation,
            expectedHash: clusterHash,
            observedHash: clusterHash,
          },
        },
      }),
    )
    const clusterObs = Result.getOrThrow(
      makeJevObservation({
        cycleId: fixture.observation.payload.cycleId,
        authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
        portfolio: clusterPortfolio,
        protocol: fixture.protocol,
        snapshot: fixture.snapshot,
        ...(fixture.observation.payload.xenonHistory === undefined
          ? {}
          : { xenonHistory: fixture.observation.payload.xenonHistory }),
        ...(fixture.observation.payload.equityShortEligibility === undefined
          ? {}
          : { equityShortEligibility: fixture.observation.payload.equityShortEligibility }),
      }),
    )
    const clusterOwned = Result.getOrThrow(ownJevObservation(clusterObs.payload))
    const clusterBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(clusterOwned, expiresAt, JevBatchPlanVersion.V8, {
        servingPolicy: combinedPolicy,
      }),
    )
    const clusterRequested = clusterBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(clusterRequested.map((c) => c.symbol)).toEqual(['AAPL'])
    const evaluated = await dispatchAndEvaluateEntry({
      batch: clusterBatch,
      servingPolicy: combinedPolicy,
      entryMode: 'APPROVE',
    })
    const evidence = Result.getOrThrow(
      prepareJevDecisionEvidence(clusterBatch, evaluated.evaluated.result!, clusterBatch.plan.observedAt),
    )
    const target = Result.getOrThrow(decideJevEntry(evidence, { servingPolicy: combinedPolicy }))
    expect(target.selectedSymbols).toEqual([])
    expect(target.entryPlanRejections['AAPL']).toBe('NO_FUNDED_CANDIDATES')
  })

  const buildEntryExecutionDecisionInput = (options: {
    readonly fixture: ReturnType<typeof buildOrbFixture>
    readonly entryTarget: JevEntryTarget
  }): ExecutionDecisionInput => {
    const { fixture, entryTarget } = options
    const { protocol, snapshot, portfolio } = fixture
    if (portfolio.purpose !== JevPurpose.Entry) throw new Error('Expected entry portfolio')
    const accountId = portfolio.brokerState.account.accountId
    const brokerState = portfolio.brokerState
    const evaluatedAt = utcInstantFromEpochMillis(Date.parse(entryTarget.decidedAt) + 50)
    const draft = nativeJevCycleDraft(protocol, snapshot.manifest.calendar, accountId, 'a'.repeat(64))
    const initialCycle = makeInitialCycle(draft, brokerState.account.observedAt)
    const cycle = {
      ...initialCycle,
      state: CycleState.Active,
      bindings: { ...initialCycle.bindings, snapshotId: snapshot.manifest.snapshotId },
    }
    const riskPolicy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, protocol.universe))
    const policyHash = Result.getOrThrow(canonicalHashV1Result(riskPolicy))
    const decisionHash = Result.getOrThrow(canonicalHashV1Result(entryTarget))
    const decisionBinding = Result.getOrThrow(executionMarketDataBinding(snapshot))
    const decisionRows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(
        cycle,
        protocol,
        xenonTestSession.calendar,
        evaluatedAt,
        entryTarget.selectedSymbols,
        IntradaySnapshotPurpose.EntryPricing,
      ),
    )
    const pricingRaw = makeIntradayMomentumTestSnapshot(
      protocol,
      { ...pricingQuery, archiveWatermarks: [] },
      Object.fromEntries(entryTarget.selectedSymbols.map((s) => [s, 0])),
    )
    const pricingQuotes = pricingRaw.quotes.map((q) => {
      const sourceQuote = snapshot.latestQuotes[q.symbol]
      return {
        ...q,
        bidPrice: sourceQuote?.bidPrice ?? 100.0,
        askPrice: sourceQuote?.askPrice ?? 100.02,
        bidSize: sourceQuote?.bidSize ?? 500,
        askSize: sourceQuote?.askSize ?? 500,
        eventAt: utcInstantFromEpochMillis(Date.parse(evaluatedAt) - 200),
        ingestedAt: utcInstantFromEpochMillis(Date.parse(evaluatedAt) - 100),
      }
    })
    const pricingSnapshot = streamingFixtureFromRaw({ ...pricingRaw, quotes: pricingQuotes }, pricingQuery).snapshot
    const pricingBinding = Result.getOrThrow(executionMarketDataBinding(pricingSnapshot))
    const pricingRows = Result.getOrThrow(persistIntradayRecordRows(pricingSnapshot))
    const priceMicros: Record<string, string> = {}
    const bidPriceMicros: Record<string, string> = {}
    const askPriceMicros: Record<string, string> = {}
    const entryQuotes: Record<string, { readonly eventAt: string; readonly maximumAgeMs: number }> = {}
    for (const symbol of entryTarget.selectedSymbols) {
      const quote = pricingSnapshot.latestQuotes[symbol]!
      const bid = Result.getOrThrow(priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')).toString()
      const ask = Result.getOrThrow(priceNumberToMicros(quote.askPrice, 'ask', 'UP')).toString()
      bidPriceMicros[symbol] = bid
      askPriceMicros[symbol] = ask
      priceMicros[symbol] = ask
      entryQuotes[symbol] = {
        eventAt: quote.eventAt,
        maximumAgeMs:
          pricingBinding.schemaVersion === 'bayn.execution-market-data-binding.v3'
            ? pricingBinding.maximumQuoteAgeMs
            : protocol.maximumQuoteAgeMs,
      }
    }
    const referencePrices = Result.getOrThrow(
      intradayReferencePrices(cycle.identity.executionSessionDate, pricingBinding, {
        priceMicros,
        bidPriceMicros,
        askPriceMicros,
      }),
    )
    const targetWeights = jevPlanningTargetWeights(entryTarget)
    const useRiskParity = usesTimedAlphaFilter(protocol)
    const enforceTargetWeightCap = isJevProtocolV52OrNewer(protocol)
    const leveragedMaximumWeight =
      isJevProtocolV56OrNewer(protocol) && protocol.maximumSymbolWeight > 1 ? protocol.maximumSymbolWeight : undefined
    const maxBuy = Result.getOrThrow(
      maximumFundedBuyQuantities({
        plans: entryTarget.exitPolicy.plans,
        askPriceMicros,
        targetWeights,
        capitalMicros: brokerState.account.equityMicros,
        precision: protocol.executionModel.precision,
        ...(leveragedMaximumWeight === undefined ? {} : { maximumWeight: leveragedMaximumWeight }),
        ...(useRiskParity
          ? {
              sizingMode: executionRiskParityMode(protocol, committedTripleRisk(entryTarget)),
              ...(enforceTargetWeightCap ? { enforceTargetWeightCap: true } : {}),
            }
          : {}),
      }),
    )
    const maxSell = Object.values(entryTarget.exitPolicy.plans).some(isShortExitPlan)
      ? Result.getOrThrow(
          maximumFundedSellQuantities({
            plans: entryTarget.exitPolicy.plans,
            bidPriceMicros,
            bidSize: Object.fromEntries(
              entryTarget.selectedSymbols.map((s) => [s, pricingSnapshot.latestQuotes[s]?.bidSize ?? 0]),
            ),
            targetWeights,
            capitalMicros: brokerState.account.equityMicros,
            precision: protocol.executionModel.precision,
            ...(leveragedMaximumWeight === undefined ? {} : { maximumWeight: leveragedMaximumWeight }),
            ...(isJevProtocolV56OrNewer(protocol)
              ? { collateralCapitalMicros: brokerState.account.buyingPowerMicros }
              : {}),
            ...(useRiskParity
              ? {
                  sizingMode: executionRiskParityMode(protocol, committedTripleRisk(entryTarget)),
                  ...(enforceTargetWeightCap ? { enforceTargetWeightCap: true } : {}),
                }
              : {}),
          }),
        )
      : Object.fromEntries(entryTarget.selectedSymbols.map((s) => [s, '0']))
    const shortEntries = protectedEntryShortEligibility(entryTarget)
    const executionSession = Result.getOrThrow(
      bindCycleExecutionSession({
        cycle,
        executionSessionDate: cycle.identity.executionSessionDate,
        planningBrokerState: {
          observedAt: brokerState.positionsObservedAt,
          contentHash: Result.getOrThrow(reconciledStateHash(brokerState)),
        },
        calendar: xenonTestSession.calendar,
        executionModel: protocol.executionModel,
      }),
    )
    const plannerInput = {
      schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
      strategyName: cycle.identity.strategyName,
      cycleId: cycle.identity.cycleId,
      decisionHash,
      policyHash,
      accountId,
      signalDate: cycle.identity.executionSessionDate,
      targetWeights,
      brokerState,
      referencePrices,
      precision: protocol.executionModel.precision,
      allocationCapitalMicros: brokerState.account.equityMicros,
      executionTerms: {
        executionPurpose: 'disjoint-entry' as const,
        orderType: OrderType.Limit as const,
        timeInForce: TimeInForce.Day as const,
        priceReference: 'verified-adverse-quote-boundary' as const,
        snapshotId: pricingBinding.snapshotId,
        snapshotContentHash: pricingBinding.contentHash,
        maximumBuyQuantityAtoms: maxBuy,
        maximumSellQuantityAtoms: maxSell,
        ...(Object.keys(shortEntries).length === 0 ? {} : { equityShortEntries: shortEntries }),
      },
      maximumInputAgeMs: riskPolicy.maxBrokerStateAgeMs,
      submissionCutoffAt: cycle.window.submissionCutoffAt,
      observedAt: evaluatedAt,
    }
    const targetPlan = Result.getOrThrow(planTargets(plannerInput))
    const authorityObservation = {
      authority: {
        schemaVersion: legacyAuthorityStateSchemaVersion,
        generationHash: authorityGenerationHash,
        effective: Authority.Execution,
        maximum: Authority.Execution,
        kill: KillState.Clear,
        version: 1,
        updatedAt: evaluatedAt,
      },
      observedAt: evaluatedAt,
    }
    const reconciliation = {
      brokerState,
      riskContext: {
        tradingDate: cycle.identity.executionSessionDate,
        authority: null,
        authorityObservedAt: null,
        unknownMutationCount: 0,
        dailyTradedNotionalMicros: '0',
        dayStartEquityMicros: brokerState.account.equityMicros,
        peakEquityMicros: brokerState.account.equityMicros,
      },
    }
    const entryLimitSlippageBps = Math.min(
      riskPolicy.maxAdverseSlippageBps,
      ...entryTarget.selectedSymbols.map((s) => jevEntryPriceAllowances(protocol, s).limitSlippageBps),
    )
    const riskInputs = Result.getOrThrow(
      reduceRiskInputs({
        limitSlippageBps: entryLimitSlippageBps,
        minimumSellPriceMicros: protectedEntrySellPriceFloors(entryTarget),
        maximumBuyPriceMicros: protectedEntryBuyPriceCeilings(entryTarget),
        ...(Object.keys(shortEntries).length === 0 ? {} : { equityShortEntries: shortEntries }),
        entryQuotes,
        executionModel: protocol.executionModel,
        reconciliation,
        authorityObservation,
        executionSession,
        targetPlan,
        snapshotContentHash: pricingBinding.contentHash,
        executionMarketData: pricingBinding,
        evaluatedAt,
      }),
    )
    return {
      cycle,
      snapshot: {
        snapshotId: snapshot.manifest.snapshotId,
        contentHash: snapshot.manifest.contentHash,
        finalizedAt: snapshot.manifest.observedAt,
      },
      compiledDecision: entryTarget,
      decisionMarketData: decisionBinding,
      executionMarketData: pricingBinding,
      decisionMarketDataRows: decisionRows,
      executionMarketDataRows: pricingRows,
      plannerInput,
      targetPlan,
      policy: riskPolicy,
      entryLimitSlippageBps,
      riskInputs,
      authorityGenerationHash,
      riskContext: executionRiskContext(reconciliation, authorityObservation),
      executionSession,
      submissionCutoffAt: cycle.window.submissionCutoffAt,
    }
  }

  test('entry execution validation boundary accepts ORB and incumbent targets only under the authorized policy and preserves incumbent parity', async () => {
    const baseOrb = createOpeningRangeBreakoutSetup({
      candidateSymbols: ['AMD', 'MSFT', 'AAPL'],
      protectiveStopBps: 120,
      profitTargetBps: 240,
    })
    const combinedPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: true, setup: baseOrb })
    const orbOnlyPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: false, setup: baseOrb })
    const fixture = buildOrbFixture({
      protocolDocument: activeJevProtocolDocument,
      minute: 29,
      direction: 'LONG',
      breakingSymbol: 'AAPL',
    })
    const expiresAt = utcInstantFromEpochMillis(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs)
    const batch = Result.getOrThrow(
      prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
        servingPolicy: combinedPolicy,
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    const requested = batch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    const incumbentReq = requested.find((c) => c.request.request.numericalState['xenonCandidate'] !== undefined)!
    const orbReq = requested.find((c) => c.request.request.numericalState['setupCandidate'] !== undefined)!

    // Dual xenonCandidate + setupCandidate must fail closed in extractSetupBindingFromNumericalState.
    expect(
      extractSetupBindingFromNumericalState({
        xenonCandidate: incumbentReq.request.request.numericalState['xenonCandidate']!,
        setupCandidate: orbReq.request.request.numericalState['setupCandidate']!,
      }),
    ).toBeUndefined()
    // Typed extraction returns binding for both incumbent and installed setup.
    expect(
      extractSetupBindingFromNumericalState(incumbentReq.request.request.numericalState)?.compiledServingPolicyHash,
    ).toBe(combinedPolicy.policyVersionHash)
    expect(
      extractSetupBindingFromNumericalState(orbReq.request.request.numericalState)?.compiledServingPolicyHash,
    ).toBe(combinedPolicy.policyVersionHash)

    // Mixed cohort: incumbent wins.
    const bothApproved = await dispatchAndEvaluateEntry({
      batch,
      servingPolicy: combinedPolicy,
      entryMode: 'APPROVE',
    })
    const incumbentEvidence = Result.getOrThrow(
      prepareJevDecisionEvidence(batch, bothApproved.evaluated.result!, batch.plan.observedAt),
    )
    const incumbentWinner = Result.getOrThrow(
      decideJevEntry(incumbentEvidence, { servingPolicy: combinedPolicy, featureFlags: OBSERVED_ON_FLAGS }),
    )

    // Mixed cohort: ORB wins when incumbent is vetoed.
    const dispatches = batch.plan.candidates.flatMap((entry) =>
      entry.status === JevCandidatePlanStatus.Requested
        ? [
            Result.getOrThrow(
              makeJevDispatch({
                request: entry.request,
                claimedAt: batch.plan.observedAt,
                servingPolicy: combinedPolicy,
              }),
            ),
          ]
        : [],
    )
    const vetoIncumbentHttp = makeMockHttpClientLayer((parsed) => {
      const questions = parsed['questions'] as Record<string, unknown>
      if ('orb_evidence_identifiable' in questions) {
        return Response.json(makeOrbEntryWirePayload(parsed, 'APPROVE'))
      }
      const wire = makeV59Response(decodeXenonWire(parsed))
      return Response.json({
        ...wire,
        answers: Object.fromEntries(
          Object.entries(wire.answers).map(([k, v]) =>
            v.type === 'noul' ? [k, { ...v, noul: k.includes('trap') || k.includes('risk') ? 0.95 : 0.05 }] : [k, v],
          ),
        ),
      })
    })
    const vetoLayer = Layer.mergeAll(
      Logger.layer([]),
      JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(vetoIncumbentHttp.layer)),
      entryInferenceFixtureLayer,
      Layer.succeed(JevEvaluationStore, {
        read: () => Effect.succeed(null),
        abandon: () => Effect.die('Unexpected abandonment'),
        recordAll: () => Effect.succeed(new Map()),
      }),
      Layer.succeed(JevBatchStore, {
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
        begin: () => Effect.die('Already admitted'),
        finish: () => Effect.die('Incomplete batch'),
        complete: (plan, _obs, result) => Effect.succeed({ plan, result }),
      }),
    )
    const orbWinsRun = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(batch.plan.observedAt))
        return yield* evaluateAdmittedJevBatch({ plan: batch.plan, result: null, dispatches }, batch, {
          servingPolicy: combinedPolicy,
        })
      }).pipe(Effect.provide(vetoLayer), Effect.provide(TestClock.layer())),
    )
    const orbWinsEvidence = Result.getOrThrow(
      prepareJevDecisionEvidence(batch, orbWinsRun.result!, batch.plan.observedAt),
    )
    const orbWinner = Result.getOrThrow(
      decideJevEntry(orbWinsEvidence, { servingPolicy: combinedPolicy, featureFlags: OBSERVED_ON_FLAGS }),
    )

    for (const [label, target] of [
      ['incumbent-in-combined', incumbentWinner],
      ['orb-in-combined', orbWinner],
    ] as const) {
      expect(isOwnedJevEntryTarget(target, { servingPolicy: combinedPolicy }), label).toBe(true)
      expect(isOwnedJevEntryTarget(target), label).toBe(false)
      expect(isOwnedJevEntryTarget(target, { servingPolicy: orbOnlyPolicy }), label).toBe(false)
      expect(verifiedJevEntryTargetHash(target, { servingPolicy: combinedPolicy }), label).toBeDefined()
      expect(verifiedJevEntryTargetHash(target), label).toBeUndefined()
      expect(verifiedJevEntryTargetHash(target, { servingPolicy: orbOnlyPolicy }), label).toBeUndefined()

      const entryInput = buildEntryExecutionDecisionInput({ fixture, entryTarget: target })
      const coldTarget = JSON.parse(JSON.stringify(target)) as JevEntryTarget

      // Cold entry target schema accepts only the exact authorized policy.
      expect(
        Result.isSuccess(
          Schema.decodeUnknownResult(makeJevEntryTargetSchema({ servingPolicy: combinedPolicy }))(coldTarget),
        ),
        label,
      ).toBe(true)
      expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema)(coldTarget)), label).toBe(true)
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(makeJevEntryTargetSchema({ servingPolicy: orbOnlyPolicy }))(coldTarget),
        ),
        label,
      ).toBe(true)

      // Public execution construction (warm & cold) accepts authorized policy and rejects absent/wrong policy.
      const warmDoc = await Effect.runPromise(constructExecutionDecision(entryInput, { servingPolicy: combinedPolicy }))
      const coldInputDoc = await Effect.runPromise(
        constructExecutionDecision({ ...entryInput, compiledDecision: coldTarget }, { servingPolicy: combinedPolicy }),
      )
      expect(warmDoc.dispatchable, label).toBe(true)
      expect(coldInputDoc.contentHash, label).toBe(warmDoc.contentHash)

      for (const wrongOpts of [
        undefined,
        { servingPolicy: incumbentXenonServingPolicy },
        { servingPolicy: orbOnlyPolicy },
      ]) {
        const deniedWarm = await Effect.runPromise(Effect.result(constructExecutionDecision(entryInput, wrongOpts)))
        expect(Result.isFailure(deniedWarm), label).toBe(true)
        const deniedCold = await Effect.runPromise(
          Effect.result(constructExecutionDecision({ ...entryInput, compiledDecision: coldTarget }, wrongOpts)),
        )
        expect(Result.isFailure(deniedCold), label).toBe(true)
      }

      // Full document serialization round-trip across all public decoders.
      const coldDoc = JSON.parse(JSON.stringify(warmDoc))
      expect(Result.isSuccess(decodeExecutionDecisionDocument(coldDoc, { servingPolicy: combinedPolicy })), label).toBe(
        true,
      )
      expect(Result.isSuccess(decodeCycleDecisionDocument(coldDoc, { servingPolicy: combinedPolicy })), label).toBe(
        true,
      )
      expect(
        Result.isSuccess(
          decodeRegisteredJevExecutionDecisionDocument(coldDoc, fixture.protocol, { servingPolicy: combinedPolicy }),
        ),
        label,
      ).toBe(true)

      for (const wrongOpts of [
        undefined,
        { servingPolicy: incumbentXenonServingPolicy },
        { servingPolicy: orbOnlyPolicy },
      ]) {
        expect(Result.isFailure(decodeExecutionDecisionDocument(warmDoc, wrongOpts)), label).toBe(true)
        expect(Result.isFailure(decodeExecutionDecisionDocument(coldDoc, wrongOpts)), label).toBe(true)
        expect(Result.isFailure(decodeCycleDecisionDocument(warmDoc, wrongOpts)), label).toBe(true)
        expect(Result.isFailure(decodeCycleDecisionDocument(coldDoc, wrongOpts)), label).toBe(true)
        expect(
          Result.isFailure(decodeRegisteredJevExecutionDecisionDocument(coldDoc, fixture.protocol, wrongOpts)),
          label,
        ).toBe(true)
      }

      // Tampering setupBinding in the serialized document fails closed under the authorized policy.
      const tamperedDoc = structuredClone(coldDoc)
      const selectedSym = target.selectedSymbols[0]!
      const selectedPlanBinding = target.exitPolicy.plans[selectedSym]?.setupBinding
      expect(selectedPlanBinding?.builderRevision, label).toBeDefined()
      if (label === 'orb-in-combined') {
        expect(selectedPlanBinding?.builderRevision, label).toBe(verifiedSetupBuilderRevisionForSetup(baseOrb))
        expect(selectedPlanBinding?.builderRevision, label).not.toBe(baseOrb.ref.behaviorHash)
      } else {
        expect(selectedPlanBinding?.builderRevision, label).toBe(
          verifiedSetupBuilderRevision(selectedPlanBinding!.setupId),
        )
      }

      const tamperedTarget = structuredClone(coldTarget) as unknown as {
        exitPolicy: { plans: Record<string, { setupBinding: { builderRevision: string } }> }
      }
      tamperedTarget.exitPolicy.plans[selectedSym]!.setupBinding.builderRevision = 'f'.repeat(64)
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(makeJevEntryTargetSchema({ servingPolicy: combinedPolicy }))(tamperedTarget),
        ),
        label,
      ).toBe(true)

      tamperedDoc.strategyDecision.exitPolicy.plans[selectedSym].setupBinding.servingPolicyHash = '0'.repeat(64)
      tamperedDoc.contentHash = Result.getOrThrow(
        canonicalHashV1Result((({ contentHash: _, ...rest }) => rest)(tamperedDoc)),
      )
      expect(
        Result.isFailure(decodeExecutionDecisionDocument(tamperedDoc, { servingPolicy: combinedPolicy })),
        label,
      ).toBe(true)

      const tamperedBuilderDocRaw = structuredClone(coldDoc)
      tamperedBuilderDocRaw.strategyDecision.exitPolicy.plans[selectedSym].setupBinding.builderRevision = 'f'.repeat(64)
      const tamperedBuilderDocRehashed = structuredClone(tamperedBuilderDocRaw)
      tamperedBuilderDocRehashed.contentHash = Result.getOrThrow(
        canonicalHashV1Result((({ contentHash: _, ...rest }) => rest)(tamperedBuilderDocRehashed)),
      )
      for (const tampered of [tamperedBuilderDocRaw, tamperedBuilderDocRehashed]) {
        expect(
          Result.isFailure(decodeExecutionDecisionDocument(tampered, { servingPolicy: combinedPolicy })),
          label,
        ).toBe(true)
        expect(Result.isFailure(decodeCycleDecisionDocument(tampered, { servingPolicy: combinedPolicy })), label).toBe(
          true,
        )
        expect(
          Result.isFailure(
            decodeRegisteredJevExecutionDecisionDocument(tampered, fixture.protocol, { servingPolicy: combinedPolicy }),
          ),
          label,
        ).toBe(true)
      }
    }

    // ORB-only policy entry target round-trips through public decoders and rejects tampered builderRevision.
    const orbOnlyFixture = buildOrbFixture({
      protocolDocument: activeJevProtocolDocument,
      minute: 16,
      direction: 'LONG',
      breakingSymbol: 'AAPL',
    })
    const orbOnlyExpiresAt = utcInstantFromEpochMillis(
      Date.parse(orbOnlyFixture.observedAt) + orbOnlyFixture.protocol.inferenceValidityMs,
    )
    const orbOnlyBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(orbOnlyFixture.owned, orbOnlyExpiresAt, JevBatchPlanVersion.V8, {
        servingPolicy: orbOnlyPolicy,
      }),
    )
    const orbOnlyRun = await dispatchAndEvaluateEntry({
      batch: orbOnlyBatch,
      servingPolicy: orbOnlyPolicy,
      entryMode: 'APPROVE',
    })
    const orbOnlyEvidence = Result.getOrThrow(
      prepareJevDecisionEvidence(orbOnlyBatch, orbOnlyRun.evaluated.result!, orbOnlyBatch.plan.observedAt),
    )
    const orbOnlyTarget = Result.getOrThrow(decideJevEntry(orbOnlyEvidence, { servingPolicy: orbOnlyPolicy }))
    expect(orbOnlyTarget.selectedSymbols).toEqual(['AAPL'])
    expect(orbOnlyTarget.exitPolicy.plans['AAPL']?.setupBinding?.builderRevision).toBe(
      verifiedSetupBuilderRevisionForSetup(baseOrb),
    )
    expect(orbOnlyTarget.exitPolicy.plans['AAPL']?.setupBinding?.builderRevision).not.toBe(baseOrb.ref.behaviorHash)
    const orbOnlyInput = buildEntryExecutionDecisionInput({ fixture: orbOnlyFixture, entryTarget: orbOnlyTarget })
    const orbOnlyWarmDoc = await Effect.runPromise(
      constructExecutionDecision(orbOnlyInput, { servingPolicy: orbOnlyPolicy }),
    )
    const orbOnlyColdDoc = JSON.parse(JSON.stringify(orbOnlyWarmDoc))
    expect(Result.isSuccess(decodeExecutionDecisionDocument(orbOnlyColdDoc, { servingPolicy: orbOnlyPolicy }))).toBe(
      true,
    )
    expect(Result.isSuccess(decodeCycleDecisionDocument(orbOnlyColdDoc, { servingPolicy: orbOnlyPolicy }))).toBe(true)
    expect(Result.isFailure(decodeExecutionDecisionDocument(orbOnlyColdDoc))).toBe(true)
    expect(Result.isFailure(decodeCycleDecisionDocument(orbOnlyColdDoc))).toBe(true)
    const orbOnlyTamperedDoc = structuredClone(orbOnlyColdDoc)
    orbOnlyTamperedDoc.strategyDecision.exitPolicy.plans.AAPL.setupBinding.builderRevision = 'f'.repeat(64)
    orbOnlyTamperedDoc.contentHash = Result.getOrThrow(
      canonicalHashV1Result((({ contentHash: _, ...rest }) => rest)(orbOnlyTamperedDoc)),
    )
    expect(
      Result.isFailure(decodeExecutionDecisionDocument(orbOnlyTamperedDoc, { servingPolicy: orbOnlyPolicy })),
    ).toBe(true)
    expect(Result.isFailure(decodeCycleDecisionDocument(orbOnlyTamperedDoc, { servingPolicy: orbOnlyPolicy }))).toBe(
      true,
    )

    // Default incumbent-only parity: omitted policy and explicit incumbentXenonServingPolicy match bit-for-bit.
    const incumbentOnlyBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    const incumbentOnlyRun = await dispatchAndEvaluateEntry({
      batch: incumbentOnlyBatch,
      servingPolicy: incumbentXenonServingPolicy,
      entryMode: 'APPROVE',
    })
    const incumbentOnlyEvidence = Result.getOrThrow(
      prepareJevDecisionEvidence(
        incumbentOnlyBatch,
        incumbentOnlyRun.evaluated.result!,
        incumbentOnlyBatch.plan.observedAt,
      ),
    )
    const incumbentOnlyTarget = Result.getOrThrow(
      decideJevEntry(incumbentOnlyEvidence, { featureFlags: OBSERVED_ON_FLAGS }),
    )
    const incumbentOnlyInput = buildEntryExecutionDecisionInput({ fixture, entryTarget: incumbentOnlyTarget })
    const docDefault = await Effect.runPromise(constructExecutionDecision(incumbentOnlyInput))
    const docExplicit = await Effect.runPromise(
      constructExecutionDecision(incumbentOnlyInput, { servingPolicy: incumbentXenonServingPolicy }),
    )
    expect(docDefault.contentHash).toBe(docExplicit.contentHash)
    const coldIncumbentDoc = JSON.parse(JSON.stringify(docDefault))
    expect(Result.isSuccess(decodeExecutionDecisionDocument(coldIncumbentDoc))).toBe(true)
    expect(Result.isSuccess(decodeRegisteredJevExecutionDecisionDocument(coldIncumbentDoc, fixture.protocol))).toBe(
      true,
    )
  })

  test('control journal concrete store threads servingPolicy across admission, evaluation, read, and entry retention', async () => {
    const baseOrb = createOpeningRangeBreakoutSetup({
      candidateSymbols: ['AAPL', 'MSFT'],
      protectiveStopBps: 120,
      profitTargetBps: 240,
    })
    const orbPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: false, setup: baseOrb })
    const runId = '3'.repeat(64)
    const fixture = buildOrbFixture({
      protocolDocument: activeJevProtocolDocument,
      minute: 16,
      direction: 'LONG',
      breakingSymbol: 'AAPL',
    })
    const accountId = `research-control-${runId}`
    const baseState = fixture.portfolio.brokerState
    const account = { ...baseState.account, accountId }
    const stateHash = Result.getOrThrow(
      reconciledStateHash({
        account,
        positions: baseState.positions,
        positionsObservedAt: baseState.positionsObservedAt,
        orders: baseState.orders,
        ordersObservedAt: baseState.ordersObservedAt,
        accountingHash: baseState.accountingHash,
      }),
    )
    const reconciliationMaterial = {
      ...baseState.reconciliation,
      accountId,
      expectedHash: stateHash,
      observedHash: stateHash,
    }
    const { contentHash: _ignoredReconHash, ...reconWithoutHash } = reconciliationMaterial
    const controlPortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        concurrentDisjointPositions: true,
        brokerState: {
          ...baseState,
          account,
          reconciliation: {
            ...reconWithoutHash,
            contentHash: Result.getOrThrow(canonicalHashV1Result(reconWithoutHash)),
          },
        },
      }),
    )
    const controlObs = Result.getOrThrow(
      makeJevObservation({
        cycleId: Result.getOrThrow(
          canonicalHashV1Result({ runId, sessionDate: fixture.snapshot.manifest.sessionDate }),
        ),
        authorityGenerationHash: Result.getOrThrow(
          canonicalHashV1Result({ runId, scope: 'SIMULATED_CONTROL', protocol: fixture.protocol }),
        ),
        portfolio: controlPortfolio,
        protocol: fixture.protocol,
        snapshot: fixture.snapshot,
        ...(fixture.observation.payload.xenonHistory === undefined
          ? {}
          : { xenonHistory: fixture.observation.payload.xenonHistory }),
        ...(fixture.observation.payload.equityShortEligibility === undefined
          ? {}
          : { equityShortEligibility: fixture.observation.payload.equityShortEligibility }),
      }),
    )
    const ownedControl = Result.getOrThrow(ownJevObservation(controlObs.payload))
    const expiresAt = utcInstantFromEpochMillis(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs)
    const batch = Result.getOrThrow(
      prepareJevTradingSignalBatch(ownedControl, expiresAt, JevBatchPlanVersion.V8, {
        servingPolicy: orbPolicy,
      }),
    )
    const mockHttp = makeMockHttpClientLayer((parsed) => Response.json(makeOrbEntryWirePayload(parsed, 'APPROVE')))
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = `${yield* fs.makeTempDirectoryScoped()}/orb-journal`
        yield* TestClock.setTime(Date.parse(batch.plan.observedAt))
        const journal = yield* makeControlJevJournal(dir, runId, { servingPolicy: orbPolicy })
        const admitted = yield* journal.batches.begin(batch, { servingPolicy: orbPolicy })
        expect(admitted.dispatches).toHaveLength(1)
        const evaluated = yield* evaluateAdmittedJevBatch(admitted, batch, { servingPolicy: orbPolicy }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Logger.layer([]),
              JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(mockHttp.layer)),
              entryInferenceFixtureLayer,
              Layer.succeed(JevBatchStore, journal.batches),
              Layer.succeed(JevEvaluationStore, journal.evaluations),
              Layer.succeed(EntryInferenceJournal, journal.handoffs),
            ),
          ),
        )
        expect(evaluated.result).not.toBeNull()
        const reread = yield* journal.batches.read(batch.plan.batchId, { servingPolicy: orbPolicy })
        expect(reread?.result?.resultHash).toBe(evaluated.result!.resultHash)
        const decisionEvidence = Result.getOrThrow(
          prepareJevDecisionEvidence(batch, evaluated.result!, batch.plan.observedAt),
        )
        const target = Result.getOrThrow(decideJevEntry(decisionEvidence, { servingPolicy: orbPolicy }))
        const coldTarget = JSON.parse(JSON.stringify(target))
        const savedHash = yield* journal.retainEntryDecision(coldTarget)
        expect(savedHash).toBe(Result.getOrThrow(canonicalHashV1Result(target)))

        // Calling the ORB-scoped journal with a conflicting policy fails closed.
        expect(
          Result.isFailure(
            yield* Effect.result(
              journal.batches.read(batch.plan.batchId, { servingPolicy: incumbentXenonServingPolicy }),
            ),
          ),
        ).toBe(true)

        // Absent and wrong policy journals fail closed on ORB batches and cold entry decisions.
        const defaultDir = `${yield* fs.makeTempDirectoryScoped()}/default-journal`
        const defaultJournal = yield* makeControlJevJournal(defaultDir, runId)
        expect(Result.isFailure(yield* Effect.result(defaultJournal.batches.begin(batch)))).toBe(true)
        expect(Result.isFailure(yield* Effect.result(defaultJournal.retainEntryDecision(coldTarget)))).toBe(true)

        const wrongDir = `${yield* fs.makeTempDirectoryScoped()}/wrong-journal`
        const wrongJournal = yield* makeControlJevJournal(wrongDir, runId, {
          servingPolicy: incumbentXenonServingPolicy,
        })
        expect(Result.isFailure(yield* Effect.result(wrongJournal.batches.begin(batch)))).toBe(true)
        expect(Result.isFailure(yield* Effect.result(wrongJournal.retainEntryDecision(coldTarget)))).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, TestClock.layer()))),
    )
  })

  test('combined setup schedule preserves incumbent opening-pair and rolling grace windows', () => {
    const protocol = Result.getOrThrow(decodeJevProtocol(activeJevProtocolDocument))
    const baseOrb = createOpeningRangeBreakoutSetup({
      candidateSymbols: ['AAPL', 'MSFT'],
      protectiveStopBps: 120,
      profitTargetBps: 240,
    })
    const combinedPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: true, setup: baseOrb })
    const combinedSchedule = compileSetupSchedule(combinedPolicy, protocol)
    const incumbentSchedule = compileSetupSchedule(incumbentXenonServingPolicy, protocol)

    // Opening-pair minute 29 grace retries at minutes 30 and 31 remain due alongside ORB.
    for (const minute of [30, 31]) {
      const match = combinedSchedule.originatingMinuteFor(minute, 390)
      expect(match?.dueSetupIds).toContain(openingPairSetup.ref.setupId)
      expect(match?.dueSetupIds).toContain(baseOrb.ref.setupId)
      expect(originatingMinuteForSetup(openingPairSetup, minute, 390, protocol)).toBe(29)
      expect(originatingMinuteForSetup(baseOrb, minute, 390, protocol)).toBe(minute)
    }
    // Rolling minute 45 grace retries at minutes 46 and 47 remain due alongside ORB.
    for (const minute of [46, 47]) {
      const match = combinedSchedule.originatingMinuteFor(minute, 390)
      expect(match?.dueSetupIds).toContain(rollingSetup.ref.setupId)
      expect(match?.dueSetupIds).toContain(baseOrb.ref.setupId)
      expect(originatingMinuteForSetup(rollingSetup, minute, 390, protocol)).toBe(45)
      expect(originatingMinuteForSetup(baseOrb, minute, 390, protocol)).toBe(minute)
    }
    // Incumbent-only schedule stays unchanged across the full 390-minute regular session.
    const policyWithoutOrb = compileServingPolicy([...incumbentXenonServingPolicy.setups], {
      requiredTags: XENON_ORDER_TAGS,
    })
    const withoutOrbSchedule = compileSetupSchedule(policyWithoutOrb, protocol)
    for (let minute = 0; minute < 390; minute++) {
      expect(withoutOrbSchedule.originatingMinuteFor(minute, 390)).toEqual(
        incumbentSchedule.originatingMinuteFor(minute, 390),
      )
    }
    // End-to-end batch preparation at minutes 30 and 31 (opening-pair grace window) still evaluates
    // incumbent proposals under combinedPolicy even when ORB symbols emit zero candidates.
    for (const minute of [30, 31]) {
      const graceFixture = buildOrbFixture({
        protocolDocument: activeJevProtocolDocument,
        minute,
        direction: 'LONG',
        breakingSymbol: 'NVDA',
        // NVDA is outside ORB's ['AAPL', 'MSFT'] candidate set and starts moving at minute 15
        // so the incumbent opening-pair window at minute 29 emits QQQ.
        breakoutStartMinute: 15,
      })
      const expiresAt = utcInstantFromEpochMillis(
        Date.parse(graceFixture.observedAt) + graceFixture.protocol.inferenceValidityMs,
      )
      const defaultBatch = Result.getOrThrow(
        prepareJevTradingSignalBatch(graceFixture.owned, expiresAt, JevBatchPlanVersion.V8, {
          featureFlags: OBSERVED_ON_FLAGS,
        }),
      )
      const incumbentBatch = Result.getOrThrow(
        prepareJevTradingSignalBatch(graceFixture.owned, expiresAt, JevBatchPlanVersion.V8, {
          servingPolicy: incumbentXenonServingPolicy,
          featureFlags: OBSERVED_ON_FLAGS,
        }),
      )
      const combinedBatch = Result.getOrThrow(
        prepareJevTradingSignalBatch(graceFixture.owned, expiresAt, JevBatchPlanVersion.V8, {
          servingPolicy: combinedPolicy,
          featureFlags: OBSERVED_ON_FLAGS,
        }),
      )
      expect(defaultBatch.plan.batchId).toBe(incumbentBatch.plan.batchId)
      expect(defaultBatch.plan.questionSetHash).toBe(incumbentBatch.plan.questionSetHash)
      const incSymbols = incumbentBatch.plan.candidates
        .filter((c) => c.status === JevCandidatePlanStatus.Requested)
        .map((c) => c.symbol)
      const combSymbols = combinedBatch.plan.candidates
        .filter((c) => c.status === JevCandidatePlanStatus.Requested)
        .map((c) => c.symbol)
      expect(incSymbols).toEqual(['QQQ'])
      expect(combSymbols).toEqual(incSymbols)
    }
  })

  test('setup-specific sessionFlattenAt deadline is retained and enforced on late ORB funded plans', async () => {
    const customOrb = createOpeningRangeBreakoutSetup({
      candidateSymbols: ['AAPL', 'MSFT'],
      protectiveStopBps: 120,
      profitTargetBps: 240,
      maximumHoldingMinutes: 90,
      flattenBeforeCloseMinutes: 30,
      entryCutoffMinutesBeforeClose: 35,
    })
    const servingPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: false, setup: customOrb })
    // 390-minute session: minute 329 ends at 15:00 (60m before 16:00 close, 30m before 15:30 flatten).
    const fixture = buildOrbFixture({
      protocolDocument: activeJevProtocolDocument,
      minute: 329,
      direction: 'LONG',
      breakingSymbol: 'AAPL',
    })
    const expiresAt = utcInstantFromEpochMillis(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs)
    const batch = Result.getOrThrow(
      prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, { servingPolicy }),
    )
    const requested = batch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(requested).toHaveLength(1)
    const approved = await dispatchAndEvaluateEntry({ batch, servingPolicy, entryMode: 'APPROVE' })
    const evidence = Result.getOrThrow(
      prepareJevDecisionEvidence(batch, approved.evaluated.result!, batch.plan.observedAt),
    )
    const entryTarget = Result.getOrThrow(decideJevEntry(evidence, { servingPolicy }))
    expect(entryTarget.selectedSymbols).toEqual(['AAPL'])
    const plan = entryTarget.exitPolicy.plans['AAPL']!
    const expectedFlattenAt = utcInstantFromEpochMillis(xenonTestSession.openMs + (390 - 30) * 60_000)
    expect(plan.levels.maximumHoldingMinutes).toBeLessThanOrEqual(30)
    expect(plan.levels.source.setup).toBe('SETUP_POLICY')
    if (plan.levels.source.setup === 'SETUP_POLICY') {
      expect(plan.levels.source.state?.['sessionFlattenAt']).toBe(expectedFlattenAt)
    }
    // Even if first fill arrives 2 minutes after observation, maximumHoldDueAt never passes sessionFlattenAt.
    const delayedFillAt = utcInstantFromEpochMillis(Date.parse(fixture.observedAt) + 2 * 60_000)
    expect(Date.parse(jevPlanMaximumHoldDueAt(delayedFillAt, plan))).toBeLessThanOrEqual(Date.parse(expectedFlattenAt))
    expect(
      Date.parse(jevMaximumHoldSchedule(delayedFillAt, plan, fixture.protocol).maximumHoldDueAt),
    ).toBeLessThanOrEqual(Date.parse(expectedFlattenAt))

    // Enforce the earlier setup-specific sessionFlattenAt (15:30) end-to-end through
    // managedExitHoldDueAt and decideJevExit (MaximumHold), before firstFill + 30m (15:32).
    const beforeFlattenAt = utcInstantFromEpochMillis(Date.parse(expectedFlattenAt) - 1_000)
    const beforeHold = buildManagedHoldFromEntryTarget({
      protocolDocument: activeJevProtocolDocument,
      protocol: fixture.protocol,
      symbol: 'AAPL',
      exitPolicy: entryTarget.exitPolicy,
      exitPlan: plan,
      fillAt: delayedFillAt,
      observedAt: beforeFlattenAt,
      fillPrice: 101.0,
      bidPrice: 101.0,
      askPrice: 101.02,
    })
    expect(managedExitHoldDueAt(beforeHold.portfolio as Parameters<typeof managedExitHoldDueAt>[0], ['AAPL'])).toBe(
      expectedFlattenAt,
    )
    const earlyExit = decideJevExit({
      cycleId: beforeHold.cycle.identity.cycleId,
      sessionDate: beforeHold.cycle.identity.executionSessionDate,
      protocol: fixture.protocol,
      portfolio: beforeHold.portfolio,
      observedAt: beforeFlattenAt,
      symbol: 'AAPL',
      trigger: { reason: JevExitReason.MaximumHold },
    })
    expect(Result.isFailure(earlyExit)).toBe(true)
    if (Result.isFailure(earlyExit)) {
      const inner = earlyExit.failure.cause
      const detail = inner instanceof Error && 'cause' in inner ? String(inner.cause) : String(inner)
      expect(detail).toMatch(/not due/i)
    }

    const atFlattenAt = utcInstantFromEpochMillis(Date.parse(expectedFlattenAt) + 1_000)
    const atHold = buildManagedHoldFromEntryTarget({
      protocolDocument: activeJevProtocolDocument,
      protocol: fixture.protocol,
      symbol: 'AAPL',
      exitPolicy: entryTarget.exitPolicy,
      exitPlan: plan,
      fillAt: delayedFillAt,
      observedAt: atFlattenAt,
      fillPrice: 101.0,
      bidPrice: 101.0,
      askPrice: 101.02,
    })
    const dueExit = Result.getOrThrow(
      decideJevExit({
        cycleId: atHold.cycle.identity.cycleId,
        sessionDate: atHold.cycle.identity.executionSessionDate,
        protocol: fixture.protocol,
        portfolio: atHold.portfolio,
        observedAt: atFlattenAt,
        symbol: 'AAPL',
        trigger: { reason: JevExitReason.MaximumHold },
      }),
    )
    expect(dueExit.reason).toBe(JevExitReason.MaximumHold)
    expect(dueExit.symbols).toEqual(['AAPL'])
    expect(dueExit.targetWeights['AAPL']).toBe(0)
  })

  test('explicit compiled incumbent-only subset policies survive grouping, proposal binding, sealing, and execution validation', async () => {
    const openingOnlyPolicy = compileServingPolicy([openingDirectionalSetup, openingPairSetup])
    expect(openingOnlyPolicy.hasWorkflowSetups).toBe(false)
    expect(openingOnlyPolicy.policyVersionHash).not.toBe(incumbentXenonServingPolicy.policyVersionHash)

    // 1. All-excluded rolling-only cut: rolling setup emits under default policy, excluded under openingOnlyPolicy.
    const rollingFixture = makeObservedEntryFixture({
      protocolDocument: activeJevProtocolDocument as unknown as Exclude<
        NonNullable<Parameters<typeof makeObservedEntryFixture>[0]>['protocolDocument'],
        undefined
      >,
    })
    const rollingExpiresAt = utcInstantFromEpochMillis(
      Date.parse(rollingFixture.observedAt) + rollingFixture.protocol.inferenceValidityMs,
    )
    const defaultRollingBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(rollingFixture.owned, rollingExpiresAt, JevBatchPlanVersion.V8, {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    const defaultRollingRequested = defaultRollingBatch.plan.candidates.filter(
      (c) => c.status === JevCandidatePlanStatus.Requested,
    )
    expect(defaultRollingRequested.length).toBeGreaterThan(0)
    const rollingSymbol = defaultRollingRequested[0]!.symbol
    expect(
      Result.isSuccess(
        makeJevTradingSignalRequest(rollingFixture.owned.payload, rollingSymbol, {
          featureFlags: OBSERVED_ON_FLAGS,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        makeJevTradingSignalRequest(rollingFixture.owned.payload, rollingSymbol, {
          featureFlags: OBSERVED_ON_FLAGS,
          servingPolicy: openingOnlyPolicy,
        }),
      ),
    ).toBe(true)

    const excludedSubsetBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(rollingFixture.owned, rollingExpiresAt, JevBatchPlanVersion.V8, {
        featureFlags: OBSERVED_ON_FLAGS,
        servingPolicy: openingOnlyPolicy,
      }),
    )
    expect(excludedSubsetBatch.plan.setupPolicyHash).toBe(openingOnlyPolicy.policyVersionHash)
    expect(excludedSubsetBatch.plan.candidates.every((c) => c.status === JevCandidatePlanStatus.Excluded)).toBe(true)
    const coldExcludedJson = JSON.parse(JSON.stringify(excludedSubsetBatch.plan))
    expect(
      Result.isSuccess(
        reproduceJevTradingSignalBatch(rollingFixture.owned.payload, coldExcludedJson, {
          featureFlags: OBSERVED_ON_FLAGS,
          servingPolicy: openingOnlyPolicy,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        reproduceJevTradingSignalBatch(rollingFixture.owned.payload, coldExcludedJson, {
          featureFlags: OBSERVED_ON_FLAGS,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        reproduceJevTradingSignalBatch(rollingFixture.owned.payload, coldExcludedJson, {
          featureFlags: OBSERVED_ON_FLAGS,
          servingPolicy: incumbentXenonServingPolicy,
        }),
      ),
    ).toBe(true)

    // 2. Active incumbent-subset cut (opening minute 29): full batch -> dispatch -> decision -> execution doc round-trip.
    const openingFixture = buildOrbFixture({
      protocolDocument: activeJevProtocolDocument,
      minute: 29,
      direction: 'LONG',
      breakingSymbol: 'AAPL',
    })
    const openingExpiresAt = utcInstantFromEpochMillis(
      Date.parse(openingFixture.observedAt) + openingFixture.protocol.inferenceValidityMs,
    )
    const subsetBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(openingFixture.owned, openingExpiresAt, JevBatchPlanVersion.V8, {
        featureFlags: OBSERVED_ON_FLAGS,
        servingPolicy: openingOnlyPolicy,
      }),
    )
    expect(subsetBatch.plan.setupPolicyHash).toBe(openingOnlyPolicy.policyVersionHash)
    const subsetRequested = subsetBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(subsetRequested.length).toBeGreaterThan(0)
    for (const candidate of subsetRequested) {
      const binding = extractSetupBindingFromNumericalState(candidate.request.request.numericalState)
      expect(binding?.compiledServingPolicyHash).toBe(openingOnlyPolicy.policyVersionHash)
      expect(binding?.servingPolicyHash).toBe(openingOnlyPolicy.policyVersionHash)
      expect(binding?.builderRevision).toBe(verifiedSetupBuilderRevision(binding!.setupId))
      expect(
        Result.isSuccess(
          makeJevTradingSignalRequest(openingFixture.owned.payload, candidate.symbol, {
            featureFlags: OBSERVED_ON_FLAGS,
            servingPolicy: openingOnlyPolicy,
          }),
        ),
      ).toBe(true)
    }

    const subsetRun = await dispatchAndEvaluateEntry({
      batch: subsetBatch,
      servingPolicy: openingOnlyPolicy,
      entryMode: 'APPROVE',
    })
    const subsetEvidence = Result.getOrThrow(
      prepareJevDecisionEvidence(subsetBatch, subsetRun.evaluated.result!, subsetBatch.plan.observedAt),
    )
    const subsetTarget = Result.getOrThrow(
      decideJevEntry(subsetEvidence, {
        featureFlags: OBSERVED_ON_FLAGS,
        servingPolicy: openingOnlyPolicy,
      }),
    )
    expect(subsetTarget.selectedSymbols.length).toBe(1)
    const subsetSelectedSymbol = subsetTarget.selectedSymbols[0]!
    const subsetSelectedBinding = subsetTarget.exitPolicy.plans[subsetSelectedSymbol]?.setupBinding
    expect(subsetSelectedBinding?.compiledServingPolicyHash).toBe(openingOnlyPolicy.policyVersionHash)
    expect(subsetSelectedBinding?.builderRevision).toBe(verifiedSetupBuilderRevision(subsetSelectedBinding!.setupId))

    const coldTarget = JSON.parse(JSON.stringify(subsetTarget))
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(makeJevEntryTargetSchema({ servingPolicy: openingOnlyPolicy }))(coldTarget),
      ),
    ).toBe(true)
    expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema)(coldTarget))).toBe(true)

    const subsetEntryInput = buildEntryExecutionDecisionInput({ fixture: openingFixture, entryTarget: subsetTarget })
    const warmDoc = await Effect.runPromise(
      constructExecutionDecision(subsetEntryInput, { servingPolicy: openingOnlyPolicy }),
    )
    const coldDoc = JSON.parse(JSON.stringify(warmDoc))
    expect(Result.isSuccess(decodeExecutionDecisionDocument(coldDoc, { servingPolicy: openingOnlyPolicy }))).toBe(true)
    expect(Result.isSuccess(decodeCycleDecisionDocument(coldDoc, { servingPolicy: openingOnlyPolicy }))).toBe(true)
    for (const wrongOpts of [undefined, { servingPolicy: incumbentXenonServingPolicy }]) {
      expect(Result.isFailure(decodeExecutionDecisionDocument(warmDoc, wrongOpts))).toBe(true)
      expect(Result.isFailure(decodeExecutionDecisionDocument(coldDoc, wrongOpts))).toBe(true)
      expect(Result.isFailure(decodeCycleDecisionDocument(warmDoc, wrongOpts))).toBe(true)
      expect(Result.isFailure(decodeCycleDecisionDocument(coldDoc, wrongOpts))).toBe(true)
    }

    // 3. Explicit batch bounds on an incumbent-only policy apply during grouping (not default incumbent bounds).
    const unboundedDefault = Result.getOrThrow(
      prepareJevTradingSignalBatch(openingFixture.owned, openingExpiresAt, JevBatchPlanVersion.V8, {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    const unboundedCount = unboundedDefault.plan.candidates.filter(
      (c) => c.status === JevCandidatePlanStatus.Requested,
    ).length
    if (unboundedCount > 1) {
      const singleLegIncumbentPolicy = compileServingPolicy([...incumbentXenonServingPolicy.setups], {
        requiredTags: XENON_ORDER_TAGS,
        maxAdmittedLegsPerBatch: 1,
      })
      expect(singleLegIncumbentPolicy.hasWorkflowSetups).toBe(false)
      expect(singleLegIncumbentPolicy.policyVersionHash).not.toBe(incumbentXenonServingPolicy.policyVersionHash)
      const boundedBatch = Result.getOrThrow(
        prepareJevTradingSignalBatch(openingFixture.owned, openingExpiresAt, JevBatchPlanVersion.V8, {
          featureFlags: OBSERVED_ON_FLAGS,
          servingPolicy: singleLegIncumbentPolicy,
        }),
      )
      expect(boundedBatch.plan.setupPolicyHash).toBe(singleLegIncumbentPolicy.policyVersionHash)
      expect(
        boundedBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested).length,
      ).toBeLessThanOrEqual(1)
    }
  })

  test('enforces shared JEV_EXIT_ADVICE_MAX_SPREAD_BPS on refreshed workflow setup exit quotes, recovery, and cold readback while preserving mandatory exits', async () => {
    // 1. Exact binary 35 bps threshold and invalid-quote checks on the shared predicate.
    expect(computeExitSpreadBps(124.78125, 125.21875)).toBe(JEV_EXIT_ADVICE_MAX_SPREAD_BPS)
    expect(isExitAdviceSpreadWithinCap({ bidPrice: 124.78125, askPrice: 125.21875 })).toBe(true)
    expect(computeExitSpreadBps(124.781, 125.219)).toBeGreaterThan(JEV_EXIT_ADVICE_MAX_SPREAD_BPS)
    expect(isExitAdviceSpreadWithinCap({ bidPrice: 124.781, askPrice: 125.219 })).toBe(false)
    expect(isExitAdviceSpreadWithinCap({ bidPrice: 100.1, askPrice: 100.0 })).toBe(false)
    expect(isExitAdviceSpreadWithinCap({ bidPrice: 0, askPrice: 100.0 })).toBe(false)
    expect(isExitAdviceSpreadWithinCap({ bidPrice: Number.NaN, askPrice: 100.0 })).toBe(false)

    const atCapQuote = { bidPrice: 99.825, askPrice: 100.175 }
    const justOverCapQuote = { bidPrice: 99.82495, askPrice: 100.17505 }
    expect(computeExitSpreadBps(atCapQuote.bidPrice, atCapQuote.askPrice)).toBeLessThanOrEqual(
      JEV_EXIT_ADVICE_MAX_SPREAD_BPS,
    )
    expect(isExitAdviceSpreadWithinCap(atCapQuote)).toBe(true)
    expect(computeExitSpreadBps(justOverCapQuote.bidPrice, justOverCapQuote.askPrice)).toBeGreaterThan(
      JEV_EXIT_ADVICE_MAX_SPREAD_BPS,
    )
    expect(isExitAdviceSpreadWithinCap(justOverCapQuote)).toBe(false)

    const protocol = Result.getOrThrow(decodeJevProtocol(activeJevProtocolDocument))
    for (const direction of ['LONG', 'SHORT'] as const) {
      const orbSetup = createOpeningRangeBreakoutSetup({
        candidateSymbols: ['AAPL', 'MSFT'],
        protectiveStopBps: 120,
        profitTargetBps: 240,
      })
      const servingPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: false, setup: orbSetup })
      const breakingSymbol = 'AAPL'
      const ready = buildOrbBatchWithCustomObservedAt({
        protocolDocument: activeJevProtocolDocument,
        minute: 16,
        direction,
        breakingSymbol,
        observedOffsetMs: 1_000,
        servingPolicy,
      })
      const batch = Result.getOrThrow(ready.batchResult)
      const approvedRun = await dispatchAndEvaluateEntry({ batch, servingPolicy, entryMode: 'APPROVE' })
      const approvedEvidence = Result.getOrThrow(
        prepareJevDecisionEvidence(batch, approvedRun.evaluated.result!, batch.plan.observedAt),
      )
      const entryTarget = Result.getOrThrow(decideJevEntry(approvedEvidence, { servingPolicy }))
      const exitPlan = entryTarget.exitPolicy.plans[breakingSymbol]!

      const fillAt = xenonTestSession.at(17, 2_000)
      const fillPrice = direction === 'LONG' ? 100.9 : 99.1
      const checkpoint1At = xenonTestSession.at(19, 1_000)
      const insidePrice = 100.0
      const holdInside = buildManagedHoldFromEntryTarget({
        protocolDocument: activeJevProtocolDocument,
        protocol,
        symbol: breakingSymbol,
        exitPolicy: entryTarget.exitPolicy,
        exitPlan,
        fillAt,
        observedAt: checkpoint1At,
        fillPrice,
        bidPrice: insidePrice - 0.01,
        askPrice: insidePrice + 0.01,
      })
      const insideHold = Result.getOrThrow(holdInside.holdResult) as JevPositionHold

      // Prove both threshold quotes stay strictly inside stop bounds (so rejection is purely from spread cap).
      const decodedHoldPortfolio = Result.getOrThrow(decodeJevPortfolio(holdInside.portfolio))
      if (decodedHoldPortfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
      for (const q of [atCapQuote, justOverCapQuote]) {
        const execMicros = Result.getOrThrow(
          priceNumberToMicros(
            direction === 'SHORT' ? q.askPrice : q.bidPrice,
            direction === 'SHORT' ? 'ask' : 'bid',
            direction === 'SHORT' ? 'UP' : 'DOWN',
          ),
        )
        expect(jevProtectiveStopCrossed(execMicros, exitPlan.levels, decodedHoldPortfolio)).toBe(false)
      }

      const makePendingExitFromStore = (recorded: JevExitAdviceStoreRecordOutcomeInput): JevExitAdviceRecordedExit => ({
        request: recorded.request,
        receipt: recorded.receipt,
        entryDecisionHash: recorded.entryDecisionHash,
        checkpointMinuteEndAt: recorded.checkpointMinuteEndAt,
        contextSnapshotId: recorded.contextSnapshotId ?? null,
        facts: recorded.facts!,
        factsHash: recorded.factsHash,
        policyHash: recorded.policyHash,
        subreason: 'FAILED_THESIS',
        actionStatus: 'PENDING',
      })

      const runConsultWithRefreshedQuote = async (
        refreshedQuote: { readonly bidPrice: number; readonly askPrice: number },
        pendingExit?: JevExitAdviceRecordedExit,
      ) => {
        const baseStore = makeInMemoryAdviceStore()
        const store: JevExitAdviceStore['Service'] =
          pendingExit === undefined
            ? baseStore.store
            : {
                ...baseStore.store,
                readPositionHistory: () =>
                  Effect.succeed({
                    evaluationCount: 1,
                    latestCheckpointMinuteEndAt: pendingExit.checkpointMinuteEndAt,
                    pendingExit,
                  }),
              }
        const http = makeMockHttpClientLayer(() => Response.json(makeOrbExitWirePayload('EXIT')))
        const layer = Layer.mergeAll(
          Logger.layer([]),
          JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(http.layer)),
          Layer.succeed(JevExitAdviceStore, store),
        )
        let refreshedSnapshot: ReturnType<typeof streamingFixtureFromRaw>['snapshot'] | undefined
        const marketData = makeOrbManagementMarketData({
          protocol,
          symbol: breakingSymbol,
          direction,
          postFillClose: insidePrice,
          quotePrice: insidePrice,
          quoteForPurpose: (purpose) =>
            purpose === IntradaySnapshotPurpose.Liquidation
              ? refreshedQuote
              : { bidPrice: insidePrice - 0.01, askPrice: insidePrice + 0.01 },
          onSnapshot: (purpose, snapshot) => {
            if (purpose === IntradaySnapshotPurpose.Liquidation) refreshedSnapshot = snapshot
          },
        })
        const target = await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(checkpoint1At))
            const prepared = yield* prepareJevPositionExitConsultation({
              hold: insideHold,
              cycle: holdInside.cycle,
              calendar: xenonTestSession.calendar,
              marketData,
              loadContextSnapshot: makeJevExitContextLoader(marketData),
              beforeMs: Date.parse(xenonTestSession.at(40, 0)),
              servingPolicy,
            })
            expect(prepared).toBeDefined()
            expect(prepared!.mode).toBe(pendingExit === undefined ? 'CONSULT' : 'RECOVER')
            return yield* executeJevPositionExitConsultation(prepared!)
          }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
        )
        return { target, recorded: baseStore.recorded, refreshedSnapshot: refreshedSnapshot! }
      }

      // 2. CONSULT with refreshed quote AT 35.00 bps succeeds and reproduces cold.
      const atCapConsult = await runConsultWithRefreshedQuote(atCapQuote)
      expect(atCapConsult.target).toBeDefined()
      expect(atCapConsult.target!.reason).toBe(JevExitReason.JevExitAdvice)
      const atCapColdJson = JSON.parse(JSON.stringify(atCapConsult.target!))
      expect(Result.isSuccess(decideJevExit(atCapConsult.target!.evidence, { servingPolicy }))).toBe(true)
      expect(
        Result.isSuccess(Schema.decodeUnknownResult(makeJevExitTargetSchema({ servingPolicy }))(atCapColdJson)),
      ).toBe(true)
      expect(Result.isSuccess(verifyJevExitTargetOnce(atCapColdJson, { servingPolicy }))).toBe(true)
      const atCapOwned = {
        ...atCapConsult.target!,
        evidence: {
          ...atCapConsult.target!.evidence,
          portfolio: Result.getOrThrow(decodeJevPortfolio(atCapConsult.target!.evidence.portfolio)),
        },
      }
      expect(verifyOwnedJevExitTarget(atCapOwned, { servingPolicy })).toBeDefined()

      // 3. CONSULT with refreshed quote JUST OVER 35 bps fails closed, while persisting the paid EXIT record.
      const overCapConsult = await runConsultWithRefreshedQuote(justOverCapQuote)
      expect(overCapConsult.target).toBeUndefined()
      expect(overCapConsult.recorded).toHaveLength(1)
      expect(overCapConsult.recorded[0]!.action).toBe('EXIT')

      // Cold readback against the exact refreshed >35 bps liquidation snapshot MUST fail closed.
      const overCapRows = Result.getOrThrow(persistIntradayRecordRows(overCapConsult.refreshedSnapshot))
      const overCapEvidence = {
        ...atCapConsult.target!.evidence,
        trigger: {
          ...atCapConsult.target!.evidence.trigger,
          manifest: overCapConsult.refreshedSnapshot.manifest,
          rows: overCapRows,
        },
      }
      const forgedOverCapTargetJson = JSON.parse(JSON.stringify({ ...atCapConsult.target!, evidence: overCapEvidence }))
      expect(Result.isFailure(decideJevExit(overCapEvidence, { servingPolicy }))).toBe(true)
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(makeJevExitTargetSchema({ servingPolicy }))(forgedOverCapTargetJson),
        ),
      ).toBe(true)
      expect(Result.isFailure(verifyJevExitTargetOnce(forgedOverCapTargetJson, { servingPolicy }))).toBe(true)
      expect(
        verifyOwnedJevExitTarget(
          {
            ...atCapConsult.target!,
            evidence: { ...overCapEvidence, portfolio: atCapOwned.evidence.portfolio },
          },
          { servingPolicy },
        ),
      ).toBeUndefined()

      // 4. RECOVER path with tight initial quote: just-over refreshed quote fails closed; at-threshold succeeds.
      const pendingExit = makePendingExitFromStore(overCapConsult.recorded[0]!)
      const overCapRecover = await runConsultWithRefreshedQuote(justOverCapQuote, pendingExit)
      expect(overCapRecover.target).toBeUndefined()
      const atCapRecover = await runConsultWithRefreshedQuote(atCapQuote, pendingExit)
      expect(atCapRecover.target).toBeDefined()
      expect(Result.isSuccess(decideJevExit(atCapRecover.target!.evidence, { servingPolicy }))).toBe(true)

      // 5. Mandatory ProtectiveStop and MaximumHold remain unblocked under a wide (>35 bps) spread.
      const stopTriggerPrice =
        direction === 'LONG'
          ? Number(exitPlan.levels.stopPriceMicros) / 1_000_000 - 0.1
          : Number(exitPlan.levels.stopPriceMicros) / 1_000_000 + 0.1
      const wideBid = stopTriggerPrice - 0.5
      const wideAsk = stopTriggerPrice + 0.5
      expect(computeExitSpreadBps(wideBid, wideAsk)).toBeGreaterThan(JEV_EXIT_ADVICE_MAX_SPREAD_BPS)
      const wideStopHold = buildManagedHoldFromEntryTarget({
        protocolDocument: activeJevProtocolDocument,
        protocol,
        symbol: breakingSymbol,
        exitPolicy: entryTarget.exitPolicy,
        exitPlan,
        fillAt,
        observedAt: checkpoint1At,
        fillPrice,
        bidPrice: wideBid,
        askPrice: wideAsk,
      })
      const wideStopExit = Result.getOrThrow(
        decideJevExit({
          cycleId: wideStopHold.cycle.identity.cycleId,
          sessionDate: wideStopHold.cycle.identity.executionSessionDate,
          protocol,
          portfolio: wideStopHold.portfolio,
          observedAt: checkpoint1At,
          symbol: breakingSymbol,
          trigger: {
            reason: JevExitReason.ProtectiveStop,
            manifest: wideStopHold.snapshot.manifest,
            rows: wideStopHold.rows,
          },
        }),
      )
      expect(wideStopExit.reason).toBe(JevExitReason.ProtectiveStop)

      const maxHoldDueAt = jevPlanMaximumHoldDueAt(fillAt, exitPlan)
      const wideMaxHold = buildManagedHoldFromEntryTarget({
        protocolDocument: activeJevProtocolDocument,
        protocol,
        symbol: breakingSymbol,
        exitPolicy: entryTarget.exitPolicy,
        exitPlan,
        fillAt,
        observedAt: maxHoldDueAt,
        fillPrice,
        bidPrice: wideBid,
        askPrice: wideAsk,
      })
      const wideMaxHoldExit = Result.getOrThrow(
        decideJevExit({
          cycleId: wideMaxHold.cycle.identity.cycleId,
          sessionDate: wideMaxHold.cycle.identity.executionSessionDate,
          protocol,
          portfolio: wideMaxHold.portfolio,
          observedAt: maxHoldDueAt,
          symbol: breakingSymbol,
          trigger: { reason: JevExitReason.MaximumHold },
        }),
      )
      expect(wideMaxHoldExit.reason).toBe(JevExitReason.MaximumHold)
    }
  })

  test('enforces #18077 onset-only streak, remaining portfolio slots, Reg-T 150% SHORT margin, and exact boundary retest through shared dispatch and management', async () => {
    const protocol = Result.getOrThrow(decodeJevProtocol(activeJevProtocolDocument))
    const orbSetup = createOpeningRangeBreakoutSetup({
      candidateSymbols: ['AAPL', 'MSFT'],
      protectiveStopBps: 120,
      profitTargetBps: 240,
    })
    const servingPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: false, setup: orbSetup })
    const makeProposalContextFromFixture = (fixture: ReturnType<typeof buildOrbFixture>) => {
      const { portfolio, snapshot } = fixture
      if (portfolio.purpose !== JevPurpose.Entry) throw new Error('Expected entry portfolio')
      return {
        sessionDate: snapshot.manifest.sessionDate,
        observedAt: snapshot.manifest.observedAt,
        rangeStartAt: snapshot.manifest.rangeStartAt,
        rangeEndAt: snapshot.manifest.rangeEndAt,
        decisionDelaySeconds: protocol.decisionDelaySeconds,
        calendar: snapshot.manifest.calendar,
        bars: snapshot.bars.map((bar) => ({
          symbol: bar.symbol,
          eventAt: bar.eventAt,
          ingestedAt: bar.ingestedAt,
          channel: bar.channel,
          final: bar.final,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
          ...(bar.sourceOffset === undefined ? {} : { sourceOffset: bar.sourceOffset }),
        })),
        latestQuotes: Object.fromEntries(
          Object.entries(snapshot.latestQuotes).map(([symbol, quote]) => [
            symbol,
            {
              symbol: quote.symbol,
              eventAt: quote.eventAt,
              ...(quote.ingestedAt === undefined ? {} : { ingestedAt: quote.ingestedAt }),
              bidPrice: quote.bidPrice,
              askPrice: quote.askPrice,
              bidSize: quote.bidSize,
              askSize: quote.askSize,
            },
          ]),
        ),
        candidateSymbols: snapshot.manifest.candidateSymbols ?? [],
        excludedSymbols: new Set<string>(),
        occupiedSymbols: portfolio.brokerState.positions
          .filter((p) => BigInt(p.quantityAtoms) !== 0n)
          .map((p) => p.symbol),
        shortEligibleSymbols: snapshot.manifest.candidateSymbols ?? [],
        maxConcurrentPositions: protocol.maximumPositions,
        availableBuyingPowerMicros: portfolio.brokerState.account.buyingPowerMicros,
        minimumOrderNotionalMicros: protocol.executionModel.precision.minimumBuyNotionalMicros,
        equityMicros: portfolio.brokerState.account.equityMicros,
        sessionClosedRoundTrips: [],
        sessionIncompleteSymbols: [],
      }
    }
    const rebindFixturePortfolio = (
      fixture: ReturnType<typeof buildOrbFixture>,
      overrides: {
        readonly buyingPowerMicros?: string
        readonly cashMicros?: string
        readonly positions?: readonly ReturnType<typeof makeHeldPositionAndStop>['position'][]
        readonly orders?: readonly ReturnType<typeof makeHeldPositionAndStop>['stopOrder'][]
      },
    ) => {
      const base = fixture.portfolio
      if (base.purpose !== JevPurpose.Entry) throw new Error('Expected entry portfolio')
      const account = {
        ...base.brokerState.account,
        ...(overrides.buyingPowerMicros === undefined ? {} : { buyingPowerMicros: overrides.buyingPowerMicros }),
        ...(overrides.cashMicros === undefined ? {} : { cashMicros: overrides.cashMicros }),
      }
      const positions = [...(overrides.positions ?? base.brokerState.positions)].toSorted((a, b) =>
        a.symbol.localeCompare(b.symbol),
      )
      const orders = [...(overrides.orders ?? base.brokerState.orders)].toSorted((a, b) =>
        a.brokerOrderId.localeCompare(b.brokerOrderId),
      )
      const stateHash = Result.getOrThrow(
        reconciledStateHash({
          account,
          positions,
          positionsObservedAt: base.brokerState.positionsObservedAt,
          orders,
          ordersObservedAt: base.brokerState.ordersObservedAt,
          accountingHash: base.brokerState.accountingHash,
        }),
      )
      const portfolio = Result.getOrThrow(
        decodeJevPortfolio({
          ...base,
          brokerState: {
            ...base.brokerState,
            account,
            positions,
            orders,
            reconciliation: {
              ...base.brokerState.reconciliation,
              expectedHash: stateHash,
              observedHash: stateHash,
            },
          },
        }),
      )
      const obs = Result.getOrThrow(
        makeJevObservation({
          cycleId: fixture.observation.payload.cycleId,
          authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
          portfolio,
          protocol: fixture.protocol,
          snapshot: fixture.snapshot,
          ...(fixture.observation.payload.xenonHistory === undefined
            ? {}
            : { xenonHistory: fixture.observation.payload.xenonHistory }),
          ...(fixture.observation.payload.equityShortEligibility === undefined
            ? {}
            : { equityShortEligibility: fixture.observation.payload.equityShortEligibility }),
        }),
      )
      return {
        ...fixture,
        portfolio,
        observation: obs,
        owned: Result.getOrThrow(ownJevObservation(obs.payload)),
      }
    }
    const makeHeldPositionAndStop = (accountId: string, observedAt: string, symbol: string, idx: number) => ({
      position: {
        schemaVersion: 'bayn.position.v2' as const,
        accountId,
        symbol,
        quantityAtoms: '10000000',
        averageEntryPriceMicros: '100000000',
        costBasisMicros: '1000000000',
        marketPriceMicros: '100000000',
        marketValueMicros: '1000000000',
        unrealizedPnlMicros: '0',
        observedAt,
      },
      stopOrder: {
        schemaVersion: 'bayn.order.v3' as const,
        accountId,
        brokerOrderId: `held-orb-slot-stop-${idx}`,
        clientOrderId: `held-orb-slot-client-${idx}`,
        intentId: String(idx + 3).repeat(64),
        symbol,
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: '10000000',
        filledQuantityAtoms: '0',
        limitPriceMicros: '98500000',
        stopPriceMicros: '99000000',
        status: OrderStatus.New,
        observedAt,
      },
    })

    // 1. Continuation streak (streak === 3 at minute 17 with breakoutStartMinute=15) emits 0 requests
    //    and maps BREAKOUT_ALREADY_CONFIRMED to NO_SIGNAL.
    const continuationFixture = buildOrbFixture({
      protocolDocument: activeJevProtocolDocument,
      minute: 17,
      direction: 'LONG',
      breakingSymbol: 'AAPL',
      breakoutStartMinute: 15,
    })
    const continuationExpiresAt = utcInstantFromEpochMillis(
      Date.parse(continuationFixture.observedAt) + continuationFixture.protocol.inferenceValidityMs,
    )
    const continuationBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(continuationFixture.owned, continuationExpiresAt, JevBatchPlanVersion.V8, {
        servingPolicy,
      }),
    )
    expect(continuationBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)).toEqual([])
    const continuationEval = orbSetup.workflow!.propose(makeProposalContextFromFixture(continuationFixture))
    expect(continuationEval.batches).toEqual([])
    expect(continuationEval.exclusions).toContainEqual(
      expect.objectContaining({
        symbol: 'AAPL',
        stage: 'BREAKOUT_ALREADY_CONFIRMED',
        category: 'NO_SIGNAL',
      }),
    )

    // 2. Remaining portfolio slots: 3 held out of maxConcurrentPositions (4) with AAPL and MSFT breaking onset.
    const multiOnsetBase = buildOrbFixture({
      protocolDocument: activeJevProtocolDocument,
      minute: 16,
      direction: 'LONG',
      breakingSymbol: 'AAPL',
      breakingSymbols: ['AAPL', 'MSFT'],
    })
    const accountId = multiOnsetBase.portfolio.brokerState.account.accountId
    const heldAt = multiOnsetBase.observedAt
    const heldEntries = ['AMZN', 'NVDA', 'QQQ'].map((sym, idx) => makeHeldPositionAndStop(accountId, heldAt, sym, idx))
    const slotLimitedFixture = rebindFixturePortfolio(multiOnsetBase, {
      positions: heldEntries.map((entry) => entry.position),
      orders: heldEntries.map((entry) => entry.stopOrder),
    })
    const slotExpiresAt = utcInstantFromEpochMillis(
      Date.parse(slotLimitedFixture.observedAt) + slotLimitedFixture.protocol.inferenceValidityMs,
    )
    const slotBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(slotLimitedFixture.owned, slotExpiresAt, JevBatchPlanVersion.V8, {
        servingPolicy,
      }),
    )
    expect(
      slotBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested).map((c) => c.symbol),
    ).toEqual(['AAPL'])
    const slotEval = orbSetup.workflow!.propose(makeProposalContextFromFixture(slotLimitedFixture))
    expect(slotEval.batches.flatMap((batch) => batch.legs.map((leg) => leg.symbol))).toEqual(['AAPL'])
    expect(slotEval.exclusions).toContainEqual(
      expect.objectContaining({
        symbol: 'MSFT',
        stage: 'MAX_POSITIONS_REACHED',
        category: 'OCCUPIED_SYMBOL',
      }),
    )

    // 3. Reg-T 150% SHORT initial margin: $14,000 BP for $10,000 target notional rejects SHORT but admits LONG.
    const shortMarginBase = buildOrbFixture({
      protocolDocument: activeJevProtocolDocument,
      minute: 16,
      direction: 'SHORT',
      breakingSymbol: 'AAPL',
    })
    const shortMarginFixture = rebindFixturePortfolio(shortMarginBase, {
      buyingPowerMicros: '14000000000',
      cashMicros: '14000000000',
    })
    const shortMarginExpiresAt = utcInstantFromEpochMillis(
      Date.parse(shortMarginFixture.observedAt) + shortMarginFixture.protocol.inferenceValidityMs,
    )
    const shortMarginBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(shortMarginFixture.owned, shortMarginExpiresAt, JevBatchPlanVersion.V8, {
        servingPolicy,
      }),
    )
    expect(shortMarginBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)).toEqual([])
    const shortMarginEval = orbSetup.workflow!.propose(makeProposalContextFromFixture(shortMarginFixture))
    expect(shortMarginEval.batches).toEqual([])
    expect(shortMarginEval.exclusions).toContainEqual(
      expect.objectContaining({
        symbol: 'AAPL',
        stage: 'INSUFFICIENT_FUNDING',
        category: 'FUNDING_REJECTION',
      }),
    )

    const longMarginBase = buildOrbFixture({
      protocolDocument: activeJevProtocolDocument,
      minute: 16,
      direction: 'LONG',
      breakingSymbol: 'AAPL',
    })
    const longMarginFixture = rebindFixturePortfolio(longMarginBase, {
      buyingPowerMicros: '14000000000',
      cashMicros: '14000000000',
    })
    const longMarginExpiresAt = utcInstantFromEpochMillis(
      Date.parse(longMarginFixture.observedAt) + longMarginFixture.protocol.inferenceValidityMs,
    )
    const longMarginBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(longMarginFixture.owned, longMarginExpiresAt, JevBatchPlanVersion.V8, {
        servingPolicy,
      }),
    )
    expect(
      longMarginBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested).map((c) => c.symbol),
    ).toEqual(['AAPL'])

    // 4. Exact boundary retest in shared exit consultation holds with 0 Jev HTTP calls;
    //    strict interior breach triggers consultation.
    for (const direction of ['LONG', 'SHORT'] as const) {
      const ready = buildOrbBatchWithCustomObservedAt({
        protocolDocument: activeJevProtocolDocument,
        minute: 16,
        direction,
        breakingSymbol: 'AAPL',
        observedOffsetMs: 1_000,
        servingPolicy,
      })
      const batch = Result.getOrThrow(ready.batchResult)
      const approvedRun = await dispatchAndEvaluateEntry({ batch, servingPolicy, entryMode: 'APPROVE' })
      const evidence = Result.getOrThrow(
        prepareJevDecisionEvidence(batch, approvedRun.evaluated.result!, batch.plan.observedAt),
      )
      const entryTarget = Result.getOrThrow(decideJevEntry(evidence, { servingPolicy }))
      const exitPlan = entryTarget.exitPolicy.plans['AAPL']!
      const fillAt = xenonTestSession.at(17, 2_000)
      const fillPrice = direction === 'LONG' ? 100.9 : 99.1
      const checkpointAt = xenonTestSession.at(19, 1_000)
      const boundaryClose = direction === 'LONG' ? 100.2 : 99.8
      const interiorClose = direction === 'LONG' ? 100.19 : 99.81

      for (const [label, closePrice, expectsConsultation] of [
        ['exact-boundary', boundaryClose, false],
        ['strict-interior', interiorClose, true],
      ] as const) {
        const holdBuild = buildManagedHoldFromEntryTarget({
          protocolDocument: activeJevProtocolDocument,
          protocol,
          symbol: 'AAPL',
          exitPolicy: entryTarget.exitPolicy,
          exitPlan,
          fillAt,
          observedAt: checkpointAt,
          fillPrice,
          bidPrice: closePrice - 0.01,
          askPrice: closePrice + 0.01,
        })
        const hold = Result.getOrThrow(holdBuild.holdResult) as JevPositionHold
        const http = makeMockHttpClientLayer(() => Response.json(makeOrbExitWirePayload('HOLD')))
        const layer = Layer.mergeAll(
          Logger.layer([]),
          JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(http.layer)),
          Layer.succeed(JevExitAdviceStore, makeInMemoryAdviceStore().store),
        )
        const marketData = makeOrbManagementMarketData({
          protocol,
          symbol: 'AAPL',
          direction,
          postFillClose: closePrice,
          quotePrice: closePrice,
        })
        const prepared = await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(checkpointAt))
            return yield* prepareJevPositionExitConsultation({
              hold,
              cycle: holdBuild.cycle,
              calendar: xenonTestSession.calendar,
              marketData,
              loadContextSnapshot: makeJevExitContextLoader(marketData),
              beforeMs: Date.parse(xenonTestSession.at(40, 0)),
              servingPolicy,
            })
          }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
        )
        if (expectsConsultation) {
          expect(prepared, `${direction}:${label}`).toBeDefined()
        } else {
          expect(prepared, `${direction}:${label}`).toBeUndefined()
          expect(http.captured, `${direction}:${label}`).toHaveLength(0)
        }
      }
    }
  })
})
