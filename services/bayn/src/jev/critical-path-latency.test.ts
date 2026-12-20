import { describe, expect, test } from 'bun:test'
import { constants, zstdCompressSync } from 'node:zlib'
import { Clock, Effect, Fiber, Layer, Logger, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { canonicalHashV1Result, sha256 } from '../hash'
import { utcInstantFromEpochMillis } from '../time'
import { JevBatchPlanVersion, makeJevBatchResult } from './batch'
import { JevBatchStore, evaluateAdmittedJevBatch } from './batch-evaluation'
import { makeNativeChartEvidence } from './chart-evidence'
import { JevClient } from './client'
import { decodeJevResponse, prepareJevRequest, type JevRequest } from './contract'
import { decideJevEntry, prepareJevDecisionEvidence } from './decision'
import { EntryInferenceJournal } from './entry-inference'
import { evaluateClaimedEntryInferences } from './entry-inference-batch'
import {
  authenticateEntryInferenceCompletion,
  decodeEntryHandoff,
  isAuthenticatedEntryInferenceCompletion,
} from './entry-inference-evidence'
import { prepareEntryInferenceInput } from './entry-inference-input'
import { fixtureEntryAnswers, nativeChartInference } from './entry-inference.test-support'
import { JevEvaluationStore, makeJevDispatch } from './evaluation'
import {
  JevOutcome,
  decodeJevEvaluationReceipt,
  isVerifiedJevEvaluationReceipt,
  makeJevEvaluationReceipt,
} from './evidence'
import {
  IntradayAlphaSetup,
  IntradayAlphaSide,
  evaluateIntradayAlphaFilter,
  prepareIntradayAlphaFilterEvaluator,
  v51TimedCooldownIntradayAlphaFilterPolicy,
} from './intraday-alpha-filter'
import { nativeJevDecisionEvidence, nativeJevFixture } from './native.test-support'
import { ownJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import { retainedJevProtocolV50Document } from './protocol'
import { JevResolutionStatus, decodeJevResolution, isVerifiedJevResolution, makeJevResolution } from './resolution'
import {
  RiskParitySide,
  defaultRiskParitySizingPolicy,
  evaluatePreparedRiskParityStopSizing,
  evaluateRiskParityEntrySizing,
} from './risk-parity-sizing'
import {
  TradeAnchoredEntrySide,
  defaultTradeAnchoredEntryPolicy,
  evaluateTradeAnchoredEntryPrice,
  prepareTradeAnchoredBracketEvaluator,
} from './trade-anchored-entry'
import { prepareJevTradingSignalBatch } from './trading-signals'

const atMs = Date.parse('2026-09-04T14:30:32.000Z')
const atIso = utcInstantFromEpochMillis(atMs)

const noFundedChartResponse = (request: JevRequest) => ({
  model: request.model,
  answers: {
    support_present: { type: 'noul' as const, noul: 0.05 },
    support_region: {
      type: 'box' as const,
      box: { top: 0.1, bottom: 0.2, left: 0.1, right: 0.2 },
      confidence: 0.1,
    },
    resistance_present: { type: 'noul' as const, noul: 0.05 },
    resistance_region: {
      type: 'box' as const,
      box: { top: 0.1, bottom: 0.2, left: 0.1, right: 0.2 },
      confidence: 0.1,
    },
    base_present: { type: 'noul' as const, noul: 0.05 },
    base_region: {
      type: 'box' as const,
      box: { top: 0.1, bottom: 0.2, left: 0.1, right: 0.2 },
      confidence: 0.1,
    },
  },
  usage: { input_tokens: 100, output_tokens: 25 },
})

const buildV50Batch = () => {
  const fx = nativeJevFixture(JevPurpose.Entry, atIso, undefined, retainedJevProtocolV50Document)
  const source = Result.getOrThrow(ownJevObservation(fx.observation.payload))
  const expiresAt = utcInstantFromEpochMillis(atMs + fx.protocol.inferenceValidityMs)
  const batch = Result.getOrThrow(prepareJevTradingSignalBatch(source, expiresAt, JevBatchPlanVersion.V8))
  const requests = batch.plan.candidates.flatMap((c) => (c.status === 'REQUESTED' ? [c.request] : []))
  return { fx, source, batch, requests }
}

const makeStubbedBatchHarness = (
  requests: ReturnType<typeof buildV50Batch>['requests'],
  options: {
    readonly readySymbols: ReadonlySet<string>
    readonly stage1DelayMs?: readonly number[]
    readonly stage2DelayMs?: number
    readonly journalDelayMs?: number
    readonly expireSymbol?: string
    readonly captureDigests?: boolean
  },
) => {
  const chartBySymbol = new Map(
    requests.map((r) => [r.symbol, Result.getOrThrow(makeNativeChartEvidence(r.request.chartSource))]),
  )
  const symbolByPngHash = new Map([...chartBySymbol.entries()].map(([symbol, ch]) => [ch.pngHash, symbol]))
  const requestBySymbol = new Map(requests.map((r) => [r.symbol, r]))
  const reqIndex = new Map(requests.map((r, i) => [r.requestId, i]))
  const journalTxSizes: number[] = []
  const journalTxSymbols: string[][] = []
  const events: string[] = []
  const outgoingDigests: {
    readonly stage: 'STAGE1' | 'STAGE2'
    readonly symbol: string
    readonly requestHash: string
    readonly bodySha256: string
    readonly zstdSha256: string
  }[] = []
  const recordedTerminals: string[] = []
  const recordedReceipts: string[] = []

  const layer = Layer.mergeAll(
    Logger.layer([]),
    Layer.succeed(JevClient, {
      evaluate: (rawInput) =>
        Effect.gen(function* () {
          const prepared = yield* Effect.fromResult(prepareJevRequest(rawInput)).pipe(Effect.orDie)
          const isStage1 = Object.values(prepared.request.questions).some((q) => q.type === 'box')
          const startedAt = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
          if (isStage1) {
            const stateObj = prepared.request.state as { source?: { symbol?: string } }
            const pngHash = (Object.keys(prepared.request.assets ?? {})[0] ?? '').replace('bayn_chart_image_', '')
            const symbol =
              stateObj.source?.symbol && requestBySymbol.has(stateObj.source.symbol)
                ? stateObj.source.symbol
                : (symbolByPngHash.get(pngHash) ?? 'UNKNOWN')
            const req = requestBySymbol.get(symbol)
            if (req === undefined) return yield* Effect.die(`Unexpected symbol ${symbol}`)
            if (options.captureDigests) {
              const buf = Buffer.from(prepared.body)
              const zstd = zstdCompressSync(buf, { params: { [constants.ZSTD_c_compressionLevel]: 1 } })
              outgoingDigests.push({
                stage: 'STAGE1',
                symbol,
                requestHash: prepared.requestHash,
                bodySha256: sha256(buf),
                zstdSha256: sha256(zstd),
              })
            }
            const delay = options.stage1DelayMs?.[reqIndex.get(req.requestId) ?? 0] ?? 0
            if (delay > 0) yield* Effect.sleep(delay)
            const chart = chartBySymbol.get(symbol)!
            const rawResp = options.readySymbols.has(symbol)
              ? nativeChartInference(rawInput, startedAt, {
                  chart,
                  protocol: req.request.protocol,
                  funding: req.request.funding,
                }).response
              : noFundedChartResponse(prepared.request)
            const response = yield* Effect.fromResult(decodeJevResponse(prepared.request, rawResp)).pipe(Effect.orDie)
            const responseHash = yield* Effect.fromResult(canonicalHashV1Result(response)).pipe(Effect.orDie)
            const completedAt = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
            events.push(`s1-done:${symbol}:${options.readySymbols.has(symbol) ? 'READY' : 'NON_READY'}`)
            return { requestHash: prepared.requestHash, responseHash, startedAt, completedAt, response }
          }
          const stateObj = prepared.request.state as {
            candidate?: { symbol?: string }
            source?: { symbol?: string }
            proposals?: readonly { readonly symbol?: string }[]
          }
          const pngHash = (Object.keys(prepared.request.assets ?? {})[0] ?? '').replace('bayn_chart_image_', '')
          const symbol =
            stateObj.source?.symbol ??
            stateObj.candidate?.symbol ??
            stateObj.proposals?.[0]?.symbol ??
            symbolByPngHash.get(pngHash) ??
            'UNKNOWN'
          events.push(`s2-start:${symbol}`)
          if (options.captureDigests) {
            const buf = Buffer.from(prepared.body)
            const zstd = zstdCompressSync(buf, { params: { [constants.ZSTD_c_compressionLevel]: 1 } })
            outgoingDigests.push({
              stage: 'STAGE2',
              symbol,
              requestHash: prepared.requestHash,
              bodySha256: sha256(buf),
              zstdSha256: sha256(zstd),
            })
          }
          if ((options.stage2DelayMs ?? 0) > 0) yield* Effect.sleep(options.stage2DelayMs!)
          const response = yield* Effect.fromResult(
            decodeJevResponse(prepared.request, {
              model: prepared.request.model,
              answers: fixtureEntryAnswers(prepared.request, (key) => (key.endsWith('_target_obstructed') ? 0.1 : 0.9)),
              usage: { input_tokens: 100, output_tokens: 25 },
            }),
          ).pipe(Effect.orDie)
          const responseHash = yield* Effect.fromResult(canonicalHashV1Result(response)).pipe(Effect.orDie)
          const completedAt = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
          return { requestHash: prepared.requestHash, responseHash, startedAt, completedAt, response }
        }),
    }),
    Layer.succeed(EntryInferenceJournal, {
      recordVisualClaims: () => Effect.succeed([]),
      recordTransitions: (transitions) =>
        Effect.gen(function* () {
          const symbols: string[] = []
          for (const tr of transitions) {
            if (tr.terminal !== null && tr.successor.kind === 'NONE') {
              recordedTerminals.push(tr.terminal.requestId)
            }
            if (tr.successor.kind === 'HANDOFF') {
              const handoff = tr.successor.handoff
              const req = requests.find((r) => r.requestId === handoff.requestId)!
              symbols.push(`${req.symbol}:${handoff.disposition.status}`)
              Result.getOrThrow(
                decodeEntryHandoff(
                  {
                    requestId: req.requestId,
                    input: req.request,
                    observedAt: req.observedAt,
                    expiresAt: req.expiresAt,
                  },
                  handoff,
                ),
              )
            }
          }
          journalTxSizes.push(transitions.length)
          journalTxSymbols.push(symbols)
          events.push(`journal-start:[${symbols.join(',')}]`)
          if ((options.journalDelayMs ?? 0) > 0) yield* Effect.sleep(options.journalDelayMs!)
          events.push(`journal-done:[${symbols.join(',')}]`)
          return transitions.map((tr) => ({
            requestId:
              tr.terminal !== null
                ? tr.terminal.requestId
                : tr.successor.kind === 'HANDOFF'
                  ? tr.successor.handoff.requestId
                  : '',
            dispatchAllowed: true,
          }))
        }),
    }),
    Layer.succeed(JevEvaluationStore, {
      read: () => Effect.succeed(null),
      abandon: () => Effect.die('Unused'),
      recordAll: (entries) =>
        Effect.sync(() => {
          for (const entry of entries) recordedReceipts.push(entry.request.requestId)
          return new Map()
        }),
    }),
    Layer.succeed(JevBatchStore, {
      read: () => Effect.succeed(null),
      pending: () => Effect.succeed([]),
      begin: () => Effect.die('Unused'),
      finish: () => Effect.die('Unused'),
      complete: (plan, _obs, result) => Effect.succeed({ plan, result }),
    }),
  )

  return { layer, journalTxSizes, journalTxSymbols, events, outgoingDigests, recordedTerminals, recordedReceipts }
}

describe('prepared proposal/filter evaluator equivalence', () => {
  const baseObs = {
    symbol: 'AAPL',
    feed: 'iex',
    observedAt: '2026-10-25T14:30:32.000Z',
    quote: {
      bidPriceMicros: '100000000',
      askPriceMicros: '100200000',
      eventAt: '2026-10-25T14:30:30.000Z',
    },
    freshTrade: {
      priceMicros: '100100000',
      eventAt: '2026-10-25T14:30:30.000Z',
    },
    completedBarClosePriceMicros: '100080000',
  }

  test.each([
    { label: 'long admitted', side: TradeAnchoredEntrySide.Long, stop: 99_000_000n, tp: 102_000_000n },
    { label: 'long invalid bracket', side: TradeAnchoredEntrySide.Long, stop: 102_000_000n, tp: 99_000_000n },
    { label: 'long crosses tp', side: TradeAnchoredEntrySide.Long, stop: 99_000_000n, tp: 100_120_000n },
    { label: 'long crosses stop', side: TradeAnchoredEntrySide.Long, stop: 100_120_000n, tp: 103_000_000n },
    { label: 'long tight stop', side: TradeAnchoredEntrySide.Long, stop: 100_050_000n, tp: 103_000_000n },
    { label: 'short admitted', side: TradeAnchoredEntrySide.Short, stop: 101_000_000n, tp: 98_000_000n },
    { label: 'short crosses tp', side: TradeAnchoredEntrySide.Short, stop: 101_000_000n, tp: 100_080_000n },
    { label: 'short tight stop', side: TradeAnchoredEntrySide.Short, stop: 100_180_000n, tp: 98_000_000n },
  ])('prepareTradeAnchoredBracketEvaluator matches full evaluator ($label)', ({ side, stop, tp }) => {
    const evaluator = prepareTradeAnchoredBracketEvaluator({
      observation: baseObs,
      side,
      policy: defaultTradeAnchoredEntryPolicy,
    })
    const fast = evaluator(stop, tp)
    const full = evaluateTradeAnchoredEntryPrice({
      observation: {
        ...baseObs,
        side,
        stopPriceMicros: stop.toString(),
        takeProfitPriceMicros: tp.toString(),
      },
      policy: defaultTradeAnchoredEntryPolicy,
    })
    expect(fast.admitted).toBe(full.admitted)
    expect(fast.rejectionReason).toBe(full.rejectionReason)
    expect(fast.anchorPriceMicros).toBe(full.anchorPriceMicros)
    expect(fast.entryLimitPriceMicros).toBe(full.entryLimitPriceMicros)
  })

  test('prepareTradeAnchoredBracketEvaluator matches pre-bracket rejections', () => {
    const cases = [
      { ...baseObs, feed: 'sip' },
      { ...baseObs, quote: { ...baseObs.quote, bidPriceMicros: '101000000', askPriceMicros: '100000000' } },
      { ...baseObs, quote: { ...baseObs.quote, eventAt: '2026-10-25T14:30:00.000Z' } },
      { ...baseObs, quote: { ...baseObs.quote, askPriceMicros: '105000000' } },
      { ...baseObs, freshTrade: { ...baseObs.freshTrade, priceMicros: '100500000' } },
      { ...baseObs, completedBarClosePriceMicros: '95000000' },
    ]
    for (const obs of cases) {
      const fast = prepareTradeAnchoredBracketEvaluator({ observation: obs, side: TradeAnchoredEntrySide.Long })(
        99_000_000n,
        102_000_000n,
      )
      const full = evaluateTradeAnchoredEntryPrice({
        observation: {
          ...obs,
          side: TradeAnchoredEntrySide.Long,
          stopPriceMicros: '99000000',
          takeProfitPriceMicros: '102000000',
        },
      })
      expect(fast).toEqual({
        admitted: full.admitted,
        rejectionReason: full.rejectionReason,
        anchorPriceMicros: full.anchorPriceMicros,
        entryLimitPriceMicros: full.entryLimitPriceMicros,
      })
    }
  })

  test('evaluatePreparedRiskParityStopSizing matches evaluateRiskParityEntrySizing', () => {
    const cases = [
      { side: RiskParitySide.Long, equity: 100_000_000_000n, plan: 100_000_000n, eff: 100_050_000n, stop: 99_000_000n },
      { side: RiskParitySide.Long, equity: 100_000_000_000n, plan: 100_000_000n, eff: 99_100_000n, stop: 99_000_000n },
      { side: RiskParitySide.Long, equity: 10_000_000n, plan: 100_000_000n, eff: 100_000_000n, stop: 99_000_000n },
      {
        side: RiskParitySide.Short,
        equity: 100_000_000_000n,
        plan: 100_000_000n,
        eff: 99_950_000n,
        stop: 101_000_000n,
        displayedBid: 5_000_000n,
      },
      {
        side: RiskParitySide.Long,
        equity: 100_000_000_000n,
        plan: 100_000_000n,
        eff: 100_000_000n,
        stop: 99_000_000n,
        remainingGross: 500_000_000n,
      },
    ]
    for (const c of cases) {
      const fast = Result.getOrThrow(
        evaluatePreparedRiskParityStopSizing(
          {
            side: c.side,
            equityMicros: c.equity,
            plannedEntryPriceMicros: c.plan,
            effectiveEntryPriceMicros: c.eff,
            stopPriceMicros: c.stop,
            quantityIncrementAtoms: 1_000_000n,
            ...(c.displayedBid === undefined ? {} : { displayedBidQuantityAtoms: c.displayedBid }),
            ...(c.remainingGross === undefined ? {} : { remainingGrossExposureMicros: c.remainingGross }),
          },
          defaultRiskParitySizingPolicy,
        ),
      )
      const full = Result.getOrThrow(
        evaluateRiskParityEntrySizing(
          {
            side: c.side,
            equityMicros: c.equity.toString(),
            plannedEntryPriceMicros: c.plan.toString(),
            effectiveEntryPriceMicros: c.eff.toString(),
            stopPriceMicros: c.stop.toString(),
            quantityIncrementAtoms: '1000000',
            ...(c.displayedBid === undefined ? {} : { displayedBidQuantityAtoms: c.displayedBid.toString() }),
            ...(c.remainingGross === undefined ? {} : { remainingGrossExposureMicros: c.remainingGross.toString() }),
          },
          defaultRiskParitySizingPolicy,
        ),
      )
      expect(fast.admitted).toBe(full.admitted)
      expect(fast.rejectionReasons).toEqual(full.rejectionReasons)
      expect(fast.targetQuantityAtoms.toString()).toBe(full.targetQuantityAtoms)
    }
    expect(
      Result.isFailure(
        evaluatePreparedRiskParityStopSizing(
          {
            side: RiskParitySide.Long,
            equityMicros: 100_000_000_000n,
            plannedEntryPriceMicros: 100_000_000n,
            effectiveEntryPriceMicros: 100_000_000n,
            stopPriceMicros: 99_000_000n,
            quantityIncrementAtoms: 1_000_000n,
          },
          { ...defaultRiskParitySizingPolicy, riskBudgetBps: 0 },
        ),
      ),
    ).toBe(true)
  })

  test('prepareIntradayAlphaFilterEvaluator matches evaluateIntradayAlphaFilter', () => {
    const cases = [
      {
        side: IntradayAlphaSide.Long,
        setup: IntradayAlphaSetup.SupportRecovery,
        gain: 10_000_000n,
        loss: 10_000_000n,
        qty: 10_000_000n,
        bid: 0n,
        lastStop: null as string | null,
      },
      {
        side: IntradayAlphaSide.Long,
        setup: IntradayAlphaSetup.SupportRecovery,
        gain: 3_000_000n,
        loss: 10_000_000n,
        qty: 10_000_000n,
        bid: 0n,
        lastStop: null,
      },
      {
        side: IntradayAlphaSide.Long,
        setup: IntradayAlphaSetup.SupportRecovery,
        gain: 400_000n,
        loss: 10_000_000n,
        qty: 10_000_000n,
        bid: 0n,
        lastStop: null,
      },
      {
        side: IntradayAlphaSide.Short,
        setup: IntradayAlphaSetup.BaseBreakdown,
        gain: 10_000_000n,
        loss: 10_000_000n,
        qty: 10_000_000n,
        bid: 10_000_000n,
        lastStop: null,
      },
      {
        side: IntradayAlphaSide.Short,
        setup: IntradayAlphaSetup.ResistanceRejection,
        gain: 10_000_000n,
        loss: 10_000_000n,
        qty: 10_000_000n,
        bid: 5_000_000n,
        lastStop: null,
      },
      {
        side: IntradayAlphaSide.Long,
        setup: IntradayAlphaSetup.BaseBreakout,
        gain: 10_000_000n,
        loss: 10_000_000n,
        qty: 10_000_000n,
        bid: 0n,
        lastStop: '2026-10-25T14:25:00.000Z',
      },
      {
        side: IntradayAlphaSide.Long,
        setup: IntradayAlphaSetup.BaseBreakout,
        gain: 10_000_000n,
        loss: 10_000_000n,
        qty: 10_000_000n,
        bid: 0n,
        lastStop: '2026-10-25T14:00:00.000Z',
      },
    ]
    for (const c of cases) {
      const evalFast = Result.getOrThrow(
        prepareIntradayAlphaFilterEvaluator(
          {
            symbol: 'AAPL',
            side: c.side,
            setup: c.setup,
            evaluatedAt: '2026-10-25T14:30:32.000Z',
            lastSameSideStopAt: c.lastStop,
          },
          v51TimedCooldownIntradayAlphaFilterPolicy,
        ),
      )
      const fast = Result.getOrThrow(
        evalFast({
          modeledGainMicros: c.gain,
          modeledLossMicros: c.loss,
          plannedTargetQuantityAtoms: c.qty,
          displayedBidQuantityAtoms: c.bid,
        }),
      )
      const full = Result.getOrThrow(
        evaluateIntradayAlphaFilter(
          {
            symbol: 'AAPL',
            side: c.side,
            setup: c.setup,
            modeledGainMicros: c.gain.toString(),
            modeledLossMicros: c.loss.toString(),
            plannedTargetQuantityAtoms: c.qty.toString(),
            displayedBidQuantityAtoms: c.bid.toString(),
            evaluatedAt: '2026-10-25T14:30:32.000Z',
            lastSameSideStopAt: c.lastStop,
          },
          v51TimedCooldownIntradayAlphaFilterPolicy,
        ),
      )
      expect(fast.admitted).toBe(full.admitted)
      expect(fast.rejectionReasons).toEqual(full.rejectionReasons)
    }
  })
})

describe('non-READY handoff journal coalescing', () => {
  test('mixed 10-symbol batch commits READY immediately and coalesces all 8 non-READY into 1 tx', async () => {
    const { requests } = buildV50Batch()
    const ready = new Set(['AAPL', 'MSFT'])
    const harness = makeStubbedBatchHarness(requests, {
      readySymbols: ready,
      stage1DelayMs: [10, 12, 14, 16, 18, 20, 22, 24, 26, 28],
      stage2DelayMs: 50,
      journalDelayMs: 25,
      captureDigests: true,
    })
    const dispatches = requests.map((r) => Result.getOrThrow(makeJevDispatch({ request: r, claimedAt: atIso })))
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(atMs)
        const fiber = yield* evaluateClaimedEntryInferences(dispatches).pipe(Effect.forkChild)
        yield* TestClock.adjust(200)
        const completions = yield* Fiber.join(fiber)
        expect(completions).toHaveLength(10)
        expect(harness.journalTxSizes.reduce((a, b) => a + b, 0)).toBe(10)
        // 2 READY commits + 1 coalesced non-READY batch of 8.
        expect(harness.journalTxSizes.filter((size) => size === 8)).toHaveLength(1)
        expect(harness.journalTxSizes.length).toBeLessThanOrEqual(3)
        // Every READY symbol starts Stage-2 right after its own journal commit completes.
        const s2IdxAapl = harness.events.indexOf('s2-start:AAPL')
        const jDoneAapl = harness.events.indexOf('journal-done:[AAPL:READY]')
        expect(jDoneAapl).toBeGreaterThanOrEqual(0)
        expect(s2IdxAapl).toBeGreaterThan(jDoneAapl)
        // Non-READY batch starts only after active READY commits finish, overlapping Stage-2.
        const nonReadyStart = harness.events.findIndex(
          (e) => e.startsWith('journal-start:[') && e.includes('NO_FUNDED_PROPOSALS'),
        )
        expect(nonReadyStart).toBeGreaterThan(jDoneAapl)
      }).pipe(Effect.provide(harness.layer), Effect.provide(TestClock.layer())),
    )
  })

  test('all-non-READY 10-symbol batch coalesces into exactly 1 journal transaction', async () => {
    const { requests } = buildV50Batch()
    const harness = makeStubbedBatchHarness(requests, {
      readySymbols: new Set(),
      stage1DelayMs: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100],
      journalDelayMs: 25,
    })
    const dispatches = requests.map((r) => Result.getOrThrow(makeJevDispatch({ request: r, claimedAt: atIso })))
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(atMs)
        const fiber = yield* evaluateClaimedEntryInferences(dispatches).pipe(Effect.forkChild)
        yield* TestClock.adjust(200)
        const completions = yield* Fiber.join(fiber)
        expect(completions).toHaveLength(10)
        expect(harness.journalTxSizes).toEqual([10])
      }).pipe(Effect.provide(harness.layer), Effect.provide(TestClock.layer())),
    )
  })

  test('interruption while non-READY symbols are buffered unwinds cleanly without committing deferred handoffs', async () => {
    const { requests } = buildV50Batch()
    const subset = requests.slice(0, 3)
    const harness = makeStubbedBatchHarness(subset, {
      readySymbols: new Set(),
      stage1DelayMs: [10, 10, 5000],
      journalDelayMs: 10,
    })
    const dispatches = subset.map((r) => Result.getOrThrow(makeJevDispatch({ request: r, claimedAt: atIso })))
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(atMs)
        const fiber = yield* evaluateClaimedEntryInferences(dispatches).pipe(Effect.forkChild)
        yield* TestClock.adjust(50)
        expect(harness.journalTxSizes).toEqual([])
        const interrupting = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild)
        yield* TestClock.adjust(10)
        yield* Fiber.join(interrupting)
        // Uncommitted terminals from the 2 finished Stage-1 calls are persisted in cleanup, with zero handoffs.
        expect(harness.journalTxSymbols.flat()).toEqual([])
        expect(harness.recordedTerminals).toHaveLength(2)
      }).pipe(Effect.provide(harness.layer), Effect.provide(TestClock.layer())),
    )
  })
})

describe('authenticated evidence equivalence and anti-forgery', () => {
  test('warm authenticated 10-symbol v50 flow matches cold JSON-cloned verification byte-for-byte', async () => {
    const { batch, requests, source } = buildV50Batch()
    const harness = makeStubbedBatchHarness(requests, {
      readySymbols: new Set(['AAPL', 'MSFT']),
      captureDigests: true,
    })
    const dispatches = requests.map((r) => Result.getOrThrow(makeJevDispatch({ request: r, claimedAt: atIso })))
    const evaluated = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(atMs)
        return yield* evaluateAdmittedJevBatch({ plan: batch.plan, result: null, dispatches }, source.payload)
      }).pipe(Effect.provide(harness.layer), Effect.provide(TestClock.layer())),
    )
    const warmResult = evaluated.result!
    const coldReceipts = warmResult.candidates.map((c) => {
      if (c.status !== 'RESOLVED' || c.receipt === null) return c
      const req = requests.find((r) => r.requestId === c.requestId)!
      const { receiptHash: _, ...mat } = c.receipt
      const clonedMat = JSON.parse(JSON.stringify(mat))
      const rebuilt = Result.getOrThrow(makeJevEvaluationReceipt(req, clonedMat))
      expect(rebuilt.receiptHash).toBe(c.receipt.receiptHash)
      expect(rebuilt).toEqual(c.receipt)
      const resolution = Result.getOrThrow(
        makeJevResolution(req, rebuilt, {
          schemaVersion: 'bayn.jev-evaluation-resolution.v1',
          requestId: req.requestId,
          status: JevResolutionStatus.Recorded,
          receiptHash: rebuilt.receiptHash,
        }),
      )
      expect(resolution.resolutionHash).toBe(c.resolution.resolutionHash)
      return {
        symbol: c.symbol,
        status: 'RESOLVED' as const,
        requestId: c.requestId,
        receipt: rebuilt,
        resolution,
      }
    })
    const coldResult = Result.getOrThrow(
      makeJevBatchResult(batch.plan, {
        schemaVersion: 'bayn.jev-batch-result.v1',
        batchId: batch.plan.batchId,
        completedAt: warmResult.completedAt,
        candidates: coldReceipts,
      }),
    )
    expect(coldResult.resultHash).toBe(warmResult.resultHash)
    const warmDecision = Result.getOrThrow(
      decideJevEntry(Result.getOrThrow(prepareJevDecisionEvidence(batch, warmResult, warmResult.completedAt))),
    )
    const coldDecision = Result.getOrThrow(
      decideJevEntry(Result.getOrThrow(prepareJevDecisionEvidence(batch, coldResult, coldResult.completedAt))),
    )
    expect(warmDecision).toEqual(coldDecision)
  })

  test('cloned, mutated, or cross-request authenticated objects never hit WeakMap fast paths', () => {
    const { fx, requests } = buildV50Batch()
    const ev = nativeJevDecisionEvidence(fx)
    const req0 = requests[0]!
    const req1 = requests[1]!
    const cand0 = ev.batchResult.candidates.find((c) => c.status === 'RESOLVED' && c.requestId === req0.requestId)!
    if (cand0.status !== 'RESOLVED' || cand0.receipt === null || cand0.receipt.outcome.status !== JevOutcome.Completed)
      throw new Error('Expected completed receipt')

    // EntryInferenceInput shallow clone is rejected from fast path if tampered.
    const preparedInput = Result.getOrThrow(prepareEntryInferenceInput(req0.request))
    expect(prepareEntryInferenceInput(preparedInput.input)).toEqual(Result.succeed(preparedInput))
    const tamperedInput = { ...preparedInput.input, protocol: { ...preparedInput.input.protocol, horizonMinutes: 999 } }
    expect(Result.isFailure(prepareEntryInferenceInput(tamperedInput))).toBe(true)

    // JevRequest shallow clone with mutation is rejected.
    const readyHandoff = cand0.receipt.outcome.completion.handoff
    if (readyHandoff.disposition.status === 'READY') {
      const preparedReq = Result.getOrThrow(prepareJevRequest(readyHandoff.disposition.jevRequest))
      expect(prepareJevRequest(preparedReq.request)).toEqual(Result.succeed(preparedReq))
      expect(Result.isFailure(prepareJevRequest({ ...preparedReq.request, state: 123 }))).toBe(true)
    }

    // Completion authentication is bound to exact identity and exact object reference.
    const authCompletion = authenticateEntryInferenceCompletion(
      {
        requestId: req0.requestId,
        observedAt: req0.observedAt,
        expiresAt: req0.expiresAt,
        inputHash: req0.requestHash,
      },
      cand0.receipt.outcome.completion,
    )
    expect(
      isAuthenticatedEntryInferenceCompletion(
        {
          requestId: req0.requestId,
          observedAt: req0.observedAt,
          expiresAt: req0.expiresAt,
          inputHash: req0.requestHash,
        },
        authCompletion,
      ),
    ).toBe(true)
    expect(
      isAuthenticatedEntryInferenceCompletion(
        {
          requestId: req1.requestId,
          observedAt: req1.observedAt,
          expiresAt: req1.expiresAt,
          inputHash: req1.requestHash,
        },
        authCompletion,
      ),
    ).toBe(false)
    expect(
      isAuthenticatedEntryInferenceCompletion(
        {
          requestId: req0.requestId,
          observedAt: req0.observedAt,
          expiresAt: req0.expiresAt,
          inputHash: req0.requestHash,
        },
        { ...authCompletion },
      ),
    ).toBe(false)

    // Verified receipt & resolution reject cross-request and shallow clones.
    expect(isVerifiedJevEvaluationReceipt(req0.requestId, cand0.receipt)).toBe(true)
    expect(isVerifiedJevEvaluationReceipt(req1.requestId, cand0.receipt)).toBe(false)
    expect(isVerifiedJevEvaluationReceipt(req0.requestId, { ...cand0.receipt })).toBe(false)
    expect(Result.isFailure(decodeJevEvaluationReceipt(req1, { ...cand0.receipt, receiptHash: 'f'.repeat(64) }))).toBe(
      true,
    )

    expect(isVerifiedJevResolution(req0.requestId, cand0.receipt, cand0.resolution)).toBe(true)
    expect(isVerifiedJevResolution(req1.requestId, cand0.receipt, cand0.resolution)).toBe(false)
    expect(isVerifiedJevResolution(req0.requestId, null, cand0.resolution)).toBe(false)
    expect(isVerifiedJevResolution(req0.requestId, cand0.receipt, { ...cand0.resolution })).toBe(false)
    expect(
      Result.isFailure(
        decodeJevResolution(req0, cand0.receipt, { ...cand0.resolution, resolutionHash: '0'.repeat(64) }),
      ),
    ).toBe(true)
  })
})
