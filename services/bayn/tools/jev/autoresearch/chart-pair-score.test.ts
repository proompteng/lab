import { describe, expect, test } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { Result, type Schema } from 'effect'

import { CycleState } from '@/src/cycle/model'
import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { computeXenonBoundedExcursionPrice } from '@/src/jev/annotated-chart-renderer'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  makeJevBatchResult,
  type JevBatchPlan,
} from '@/src/jev/batch'
import { JevFailure } from '@/src/jev/contract'
import { JevOutcome, makeJevEvaluationReceipt } from '@/src/jev/evidence'
import { makeJevResolution, JevResolutionStatus } from '@/src/jev/resolution'
import { candidateJevProtocolV59Identity } from '@/src/jev/protocol'
import { makeJevTradingSignalBatch } from '@/src/jev/trading-signals'
import { nativeJevCycleDraft } from '@/src/jev/native.test-support'
import { buildV59XenonJevRequestFromEntryInput } from '@/src/jev/v59-xenon-candidate-request'
import { evaluateV59ShadowChoiceOrderInvariance } from '@/src/jev/v59-shadow-context'
import { makeRollingObservation } from '@/src/jev/v59-shadow-context.test-support'
import {
  V59_XENON_JEV_MODEL,
  V59_XENON_QUESTION_NAMES,
  type V59XenonAnswer,
  type V59XenonJevRequest,
  type V59XenonJevResponse,
} from '@/src/jev/v59-xenon-jev-questions'
import { isContinuousMarket, regularEquitySessions } from '@/src/market-hours'
import {
  evaluateExcursion30m,
  evaluateTradeLegMark,
  indexSessionBars,
  scoreChartPairSession,
  summarizeBinaryCalibration,
  summarizeChartPairSessions,
  type ChartPairSessionReport,
  type ShadowChartReceipt,
  type ShadowStudyBar,
} from './chart-pair-score'
import { chartPairSessionReader, type PreparedChartPairItem } from './chart-pairs'
import { runScoreChartPairs } from './cli'

// ALL FIXTURES IN THIS FILE ARE SYNTHETIC TEST FIXTURES.
// They verify contract bindings, causal timing, statistics, and fail-closed controls — NOT empirical Jev performance.

const makeScoreAnswer = (
  questionCriteria: readonly Schema.Json[],
  probs: Readonly<Record<string, number>>,
  confidence = 0.85,
): V59XenonAnswer => ({
  type: 'score',
  score: Number(
    Object.entries(probs)
      .reduce((s, [k, p]) => s + Number(k) * p, 0)
      .toFixed(4),
  ),
  confidence,
  probabilities: probs,
  legend: Object.fromEntries(questionCriteria.map((criterion, idx) => [String(idx), criterion])),
})

const buildResponseForRequest = (
  request: {
    readonly questions: Readonly<Record<string, { readonly type: string; readonly criteria?: unknown }>>
  },
  overrides?: {
    readonly catalyst?: number
    readonly excursion?: number
    readonly exhaustionChase?: number
    readonly adverseReversal?: number
    readonly brokenTape?: number
    readonly chartIdentifiable?: number
    readonly vwapIdentifiable?: number
    readonly scoreProbs?: Readonly<Record<string, number>>
    readonly tapeRegimeProbs?: Readonly<Record<string, number>>
    readonly vwapPostureProbs?: Readonly<Record<string, number>>
    readonly inputTokens?: number
    readonly outputTokens?: number
  },
): V59XenonJevResponse => {
  const sp = overrides?.scoreProbs ?? { '0': 0.02, '1': 0.04, '2': 0.14, '3': 0.5, '4': 0.3 }
  const rp = overrides?.tapeRegimeProbs ?? {
    orderly_directional: 0.72,
    tight_compression: 0.16,
    erratic_whipsaw: 0.08,
    climactic_exhaustion: 0.04,
  }
  const vp = overrides?.vwapPostureProbs ?? {
    aligned_favorable: 0.7,
    aligned_adverse: 0.06,
    pinned_neutral: 0.18,
    slicing_whipsaw: 0.06,
  }
  const argmaxKey = (probs: Readonly<Record<string, number>>) =>
    Object.entries(probs).toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0]

  const answers: Record<string, V59XenonAnswer> = {
    [V59_XENON_QUESTION_NAMES.chartIdentifiable]: { type: 'noul', noul: overrides?.chartIdentifiable ?? 0.92 },
    [V59_XENON_QUESTION_NAMES.tapeRegime]: {
      type: 'choice',
      choice: argmaxKey(rp),
      confidence: 0.88,
      probabilities: rp,
    },
    [V59_XENON_QUESTION_NAMES.vwapIdentifiable]: { type: 'noul', noul: overrides?.vwapIdentifiable ?? 0.9 },
    [V59_XENON_QUESTION_NAMES.vwapPosture]: {
      type: 'choice',
      choice: argmaxKey(vp),
      confidence: 0.86,
      probabilities: vp,
    },
    [V59_XENON_QUESTION_NAMES.catalystConfirmed]: { type: 'noul', noul: overrides?.catalyst ?? 0.85 },
    [V59_XENON_QUESTION_NAMES.favorableExcursion]: { type: 'noul', noul: overrides?.excursion ?? 0.82 },
    [V59_XENON_QUESTION_NAMES.exhaustionChase]: { type: 'noul', noul: overrides?.exhaustionChase ?? 0.1 },
    [V59_XENON_QUESTION_NAMES.adverseReversal]: { type: 'noul', noul: overrides?.adverseReversal ?? 0.08 },
    [V59_XENON_QUESTION_NAMES.brokenTape]: { type: 'noul', noul: overrides?.brokenTape ?? 0.06 },
  }
  for (const scoreKey of [
    V59_XENON_QUESTION_NAMES.directionalConviction,
    V59_XENON_QUESTION_NAMES.corridorClarity,
    V59_XENON_QUESTION_NAMES.tapeQuality,
  ]) {
    const q = request.questions[scoreKey]
    const criteria = (q?.type === 'score' && Array.isArray(q.criteria) ? q.criteria : []) as readonly Schema.Json[]
    answers[scoreKey] = makeScoreAnswer(criteria, sp, 0.85)
  }
  return {
    model: V59_XENON_JEV_MODEL,
    answers,
    usage: { input_tokens: overrides?.inputTokens ?? 1_200, output_tokens: overrides?.outputTokens ?? 90 },
  }
}

const makeControlBatchResult = (
  plan: JevBatchPlan,
  observedAt: string,
  handler: (
    symbol: string,
    request: V59XenonJevRequest,
  ) =>
    | { readonly kind: 'RECEIVED'; readonly response: V59XenonJevResponse }
    | { readonly kind: 'FAILED'; readonly failure: JevFailure }
    | { readonly kind: 'UNATTEMPTED' }
    | { readonly kind: 'ABANDONED' },
) => {
  const startedMs = Date.parse(observedAt)
  const candidates = plan.candidates.map((candidate) => {
    if (candidate.status === JevCandidatePlanStatus.Excluded) {
      return { status: JevCandidateResultStatus.Excluded as const, symbol: candidate.symbol }
    }
    const req = candidate.request
    const outcomeSpec = handler(
      candidate.symbol,
      buildV59XenonJevRequestFromEntryInput(req.request).pipe(Result.getOrThrow).jevRequest as V59XenonJevRequest,
    )
    if (outcomeSpec.kind === 'UNATTEMPTED') {
      return {
        status: JevCandidateResultStatus.Unattempted as const,
        symbol: candidate.symbol,
        requestId: req.requestId,
      }
    }
    if (outcomeSpec.kind === 'ABANDONED') {
      const resolution = Result.getOrThrow(
        makeJevResolution(req, null, {
          schemaVersion: 'bayn.jev-evaluation-resolution.v1',
          requestId: req.requestId,
          status: JevResolutionStatus.Abandoned,
          abandonedAt: plan.expiresAt,
        }),
      )
      return {
        status: JevCandidateResultStatus.Resolved as const,
        symbol: candidate.symbol,
        requestId: req.requestId,
        receipt: null,
        resolution,
      }
    }
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
    const v59Req = built.jevRequest as V59XenonJevRequest
    const startedAt = new Date(startedMs + 10).toISOString()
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
    const jev =
      outcomeSpec.kind === 'RECEIVED'
        ? {
            status: 'RECEIVED' as const,
            inference: {
              requestHash: built.jevRequestHash,
              responseHash: Result.getOrThrow(canonicalHashV1Result(outcomeSpec.response)),
              startedAt: new Date(startedMs + 30).toISOString(),
              completedAt: new Date(startedMs + 130).toISOString(),
              response: outcomeSpec.response,
            },
          }
        : {
            status: 'FAILED' as const,
            failure: outcomeSpec.failure,
            httpStatus: 504,
            responseHash: null,
            usage: null,
          }
    const receipt = Result.getOrThrow(
      makeJevEvaluationReceipt(req, {
        schemaVersion: 'bayn.jev-evaluation-receipt.v3',
        requestId: req.requestId,
        startedAt,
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
    return {
      status: JevCandidateResultStatus.Resolved as const,
      symbol: candidate.symbol,
      requestId: req.requestId,
      receipt,
      resolution,
    }
  })
  return Result.getOrThrow(
    makeJevBatchResult(plan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: plan.batchId,
      completedAt: plan.expiresAt,
      candidates,
    }),
  )
}

const makeShadowReceipt = (
  item: PreparedChartPairItem,
  orientation: 'forward' | 'reversed',
  response: unknown,
): ShadowChartReceipt => {
  const wire = orientation === 'forward' ? item.candidate : item.reversed
  const startedAt = item.observedAt
  const completedAt = new Date(Date.parse(startedAt) + 500).toISOString()
  return {
    schemaVersion: 'bayn.jev-shadow-chart-receipt.v1',
    requestId: item.requestId,
    requestHash: item.diagnostics.shadowRequestHash,
    wireOrderHash: wire.wireOrderHash,
    startedAt,
    completedAt,
    status: 'COMPLETED',
    responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
    response,
  }
}

const makeShadowFailureReceipt = (
  item: PreparedChartPairItem,
  orientation: 'forward' | 'reversed',
  failure: JevFailure,
): ShadowChartReceipt => {
  const wire = orientation === 'forward' ? item.candidate : item.reversed
  const startedAt = item.observedAt
  const completedAt = new Date(Date.parse(startedAt) + 500).toISOString()
  return {
    schemaVersion: 'bayn.jev-shadow-chart-receipt.v1',
    requestId: item.requestId,
    requestHash: item.diagnostics.shadowRequestHash,
    wireOrderHash: wire.wireOrderHash,
    startedAt,
    completedAt,
    status: 'FAILED',
    failure,
    httpStatus: 504,
    responseHash: null,
  }
}

const makeShadowNoRetainedReceipt = (
  item: PreparedChartPairItem,
  orientation: 'forward' | 'reversed',
): ShadowChartReceipt => {
  const wire = orientation === 'forward' ? item.candidate : item.reversed
  const startedAt = item.observedAt
  const completedAt = new Date(Date.parse(startedAt) + 500).toISOString()
  return {
    schemaVersion: 'bayn.jev-shadow-chart-receipt.v1',
    requestId: item.requestId,
    requestHash: item.diagnostics.shadowRequestHash,
    wireOrderHash: wire.wireOrderHash,
    startedAt,
    completedAt,
    status: 'NO_RETAINED_RECEIPT',
    responseHash: null,
  }
}

const buildSessionFixture = (minutes: readonly number[] = [91]) => {
  const batches: Record<string, unknown>[] = []
  const cycles: { cycleId: string; protocolHash: string; state: CycleState; decisionHash: null }[] = []
  let accountId = ''
  let sessionDate = ''
  let regularOpenAt = ''
  let regularCloseAt = ''
  let maxExpiresAt = ''
  const plans: { plan: JevBatchPlan; observedAt: string; payload: unknown }[] = []

  for (const [idx, minute] of minutes.entries()) {
    const { observation, payload: basePayload, observedAt } = makeRollingObservation({ minute })
    const expiresAt = new Date(Date.parse(observedAt) + 10_000).toISOString()
    accountId = observation.portfolio.brokerState.account.accountId
    sessionDate = observation.snapshot.manifest.sessionDate
    const calendar = observation.snapshot.manifest.calendar
    if (isContinuousMarket(calendar)) throw new Error('Expected equity calendar')
    const draft = nativeJevCycleDraft(observation.protocol, calendar, accountId, sha256(`cycle-seed-${idx}-${minute}`))
    const payload = idx === 0 ? basePayload : { ...basePayload, cycleId: draft.identity.cycleId }
    const plan = Result.getOrThrow(
      makeJevTradingSignalBatch({ observation: payload, expiresAt, planVersion: JevBatchPlanVersion.V8 }),
    )
    const session = regularEquitySessions(calendar).find((s) => s.date === sessionDate)!
    regularOpenAt = session.openAt
    regularCloseAt = session.closeAt
    if (expiresAt > maxExpiresAt) maxExpiresAt = expiresAt
    cycles.push({
      cycleId: plan.cycleId,
      protocolHash: candidateJevProtocolV59Identity.protocolHash,
      state: CycleState.Completed,
      decisionHash: null,
    })
    plans.push({ plan, observedAt, payload })
    batches.push({
      batchId: plan.batchId,
      cycleId: plan.cycleId,
      observationHash: plan.observationHash,
      observation: payload,
      plan,
      result: null,
      purpose: observation.portfolio.purpose,
    })
  }

  const header = {
    schemaVersion: 'bayn.jev-study-session.v1' as const,
    accountBindingHash: Result.getOrThrow(
      canonicalHashV1Result({ schemaVersion: 'bayn.jev-study-account.v1', accountId }),
    ),
    sessionDate,
    asOf: maxExpiresAt,
    cycles,
  }
  return { header, batches, plans, accountId, sessionDate, regularOpenAt, regularCloseAt }
}

const makeUniformBars = (
  symbols: readonly string[],
  regularOpenAt: string,
  fromMinute: number,
  throughMinute: number,
  priceFor: (
    symbol: string,
    minute: number,
  ) => { open: number; high: number; low: number; close: number; volume?: number },
): ShadowStudyBar[] => {
  const openMs = Date.parse(regularOpenAt)
  const out: ShadowStudyBar[] = []
  for (const symbol of symbols) {
    for (let m = fromMinute; m <= throughMinute; m++) {
      const px = priceFor(symbol, m)
      out.push({
        symbol,
        eventAt: new Date(openMs + m * 60_000).toISOString(),
        open: px.open,
        high: px.high,
        low: px.low,
        close: px.close,
        volume: px.volume ?? 10_000,
        final: true,
      })
    }
  }
  return out
}

describe('offline decisive measurement for shadow Jev chart pairs (synthetic fixtures)', () => {
  test('scores matched calibration, choice-order invariance, and sequential economics end-to-end via CLI', async () => {
    const fx = buildSessionFixture([91])
    const { plan, observedAt } = fx.plans[0]!
    const { readBatch } = chartPairSessionReader(fx.header)
    const prepared = readBatch(fx.batches[0]!)!
    expect(prepared.items.length).toBeGreaterThanOrEqual(2)

    // Assign outcomes per item: first is favorable-first & profitable, second is adverse-first & unprofitable, rest are neither.
    const bars: ShadowStudyBar[] = []
    const receipts: ShadowChartReceipt[] = []
    const controlMap = new Map<string, V59XenonJevResponse>()
    const openMs = Date.parse(fx.regularOpenAt)

    prepared.items.forEach((item, idx) => {
      const baseRef = item.diagnostics.shadowReferencePrice
      const controlRef = Number(item.ctx.originatingBarCloseMicros) / 1e6
      const long = item.ctx.order.side === 'LONG'
      const favorableTarget = computeXenonBoundedExcursionPrice(
        baseRef,
        item.ctx.order.side,
        item.diagnostics.shadowExcursionBps,
        1,
      )
      const controlFavorableTarget = computeXenonBoundedExcursionPrice(
        controlRef,
        item.ctx.order.side,
        item.ctx.stopBps,
        1,
      )
      const adverseTarget = computeXenonBoundedExcursionPrice(
        baseRef,
        long ? 'SHORT' : 'LONG',
        item.diagnostics.shadowExcursionBps,
        1,
      )
      const stopPrice = Number(item.ctx.order.bracketMicros.stopPriceMicros) / 1e6
      const winPx = long
        ? Math.max(favorableTarget, controlFavorableTarget) * 1.005
        : Math.min(favorableTarget, controlFavorableTarget) * 0.995
      const losePx = long
        ? Math.min(adverseTarget * 0.995, stopPrice * 0.998)
        : Math.max(adverseTarget * 1.005, stopPrice * 1.002)

      for (let m = 92; m <= 385; m++) {
        let open = baseRef
        let high = baseRef * 1.0005
        let low = baseRef * 0.9995
        let close = baseRef
        if (idx === 0) {
          // Favorable first starting at m=94 (well after entry m=93), profitable at close.
          if (m >= 94) {
            open = winPx
            high = winPx * 1.001
            low = winPx * 0.999
            close = winPx
          }
        } else if (idx === 1) {
          // Adverse first at m=94, triggers stop cleanly inside stop-limit? Check stop-limit gap: keep open between stop and limit.
          if (m === 94) {
            const stop = stopPrice
            open = baseRef
            low = long ? stop : baseRef
            high = long ? baseRef : stop
            close = stop
          } else if (m > 94) {
            open = losePx
            high = losePx * 1.001
            low = losePx * 0.999
            close = losePx
          }
        }
        bars.push({
          symbol: item.symbol,
          eventAt: new Date(openMs + m * 60_000).toISOString(),
          open,
          high: Math.max(high, open, close),
          low: Math.min(low, open, close),
          close,
          volume: 10_000,
          final: true,
        })
      }

      // Shadow is sharper than control: high prob on idx 0, low prob on idx 1.
      const shadowExc = idx === 0 ? 0.9 : idx === 1 ? 0.1 : 0.25
      const controlExc = idx === 0 ? 0.55 : idx === 1 ? 0.65 : 0.45
      const shadowCat = idx === 0 ? 0.88 : 0.2
      const controlCat = 0.72

      const fwdResp = buildResponseForRequest(item.candidate.request, {
        excursion: shadowExc,
        catalyst: shadowCat,
        inputTokens: 1_500,
        outputTokens: 100,
      })
      // idx === 1 deliberately drifts > 0.10 on choice probabilities to verify invariance failure accounting.
      const revResp = buildResponseForRequest(item.reversed.request, {
        excursion: shadowExc,
        catalyst: shadowCat,
        ...(idx === 1
          ? {
              tapeRegimeProbs: {
                orderly_directional: 0.45,
                tight_compression: 0.35,
                erratic_whipsaw: 0.12,
                climactic_exhaustion: 0.08,
              },
            }
          : {}),
      })
      receipts.push(makeShadowReceipt(item, 'forward', fwdResp))
      receipts.push(makeShadowReceipt(item, 'reversed', revResp))
      controlMap.set(
        item.symbol,
        buildResponseForRequest(item.control.request, {
          excursion: controlExc,
          catalyst: controlCat,
          inputTokens: 1_100,
          outputTokens: 80,
        }),
      )
    })

    const controlResult = makeControlBatchResult(plan, observedAt, (symbol) => ({
      kind: 'RECEIVED',
      response: controlMap.get(symbol)!,
    }))
    fx.batches[0]!['result'] = controlResult

    const dir = mkdtempSync(join(tmpdir(), 'bayn-pair-score-'))
    try {
      const batchesText = [fx.header, ...fx.batches].map((v) => JSON.stringify(v)).join('\n') + '\n'
      const receiptsText = receipts.map((v) => JSON.stringify(v)).join('\n') + '\n'
      const barsText = bars.map((v) => JSON.stringify(v)).join('\n') + '\n'
      const batchesPath = join(dir, 'batches.ndjson')
      const receiptsPath = join(dir, 'receipts.ndjson')
      const barsPath = join(dir, 'bars.ndjson')
      writeFileSync(batchesPath, batchesText, { mode: 0o600 })
      writeFileSync(receiptsPath, receiptsText, { mode: 0o600 })
      writeFileSync(barsPath, barsText, { mode: 0o600 })

      const report = await runScoreChartPairs({
        batchesPath,
        batchesSha256: sha256(batchesText),
        receiptsPath,
        receiptsSha256: sha256(receiptsText),
        barsPath,
        barsSha256: sha256(barsText),
      })

      expect(report.schemaVersion).toBe('bayn.jev-chart-pair-score.v1')
      expect(report.grantsLiveCapitalAuthority).toBe(false)
      expect(report.studyStatus).toBe('COMPLETE')
      expect(JSON.stringify(report)).not.toContain(fx.accountId)
      expect(report.pairedCompleteCount).toBe(prepared.items.length)
      expect(report.invariancePairedCount).toBe(prepared.items.length)

      // Exact hand-verified calibration: shadow beats control on Brier & log-loss.
      const shadowDec = report.calibration.shadowForward.decisiveTouchOnly
      const controlDec = report.calibration.control.decisiveTouchOnly
      expect(shadowDec.count).toBe(2)
      expect(shadowDec.positives).toBe(1)
      expect(shadowDec.brierScore).toBeCloseTo(((0.9 - 1) ** 2 + (0.1 - 0) ** 2) / 2, 10)
      expect(shadowDec.climatologyBrier).toBeCloseTo(0.25, 10)
      expect(shadowDec.brierSkillScore).toBeCloseTo(1 - 0.01 / 0.25, 10)
      expect(shadowDec.rocAuc).toBe(1)
      expect(controlDec.rocAuc).toBe(0)
      expect(report.calibration.pairedDelta.decisiveTouchBrierDelta!).toBeLessThan(0)
      expect(report.calibration.pairedDelta.decisiveTouchRocAucDelta).toBe(1)

      // Choice-order invariance matches direct helper call.
      expect(report.choiceOrderInvariance.evaluatedPairs).toBe(prepared.items.length)
      expect(report.choiceOrderInvariance.failedPairs).toBe(1)
      expect(report.choiceOrderInvariance.passedPairs).toBe(prepared.items.length - 1)
      const directInv = Result.getOrThrow(
        evaluateV59ShadowChoiceOrderInvariance(
          prepared.items[1]!.candidate.request,
          receipts.find(
            (r) =>
              r.requestId === prepared.items[1]!.requestId &&
              r.wireOrderHash === prepared.items[1]!.candidate.wireOrderHash,
          )!.status === 'COMPLETED'
            ? ((
                receipts.find(
                  (r) =>
                    r.requestId === prepared.items[1]!.requestId &&
                    r.wireOrderHash === prepared.items[1]!.candidate.wireOrderHash,
                ) as Extract<ShadowChartReceipt, { status: 'COMPLETED' }>
              ).response as never)
            : (null as never),
          (
            receipts.find(
              (r) =>
                r.requestId === prepared.items[1]!.requestId &&
                r.wireOrderHash === prepared.items[1]!.reversed.wireOrderHash,
            ) as Extract<ShadowChartReceipt, { status: 'COMPLETED' }>
          ).response as never,
        ),
      )
      expect(report.candidates[1]!.invarianceReport).toEqual(directInv)

      // Sequential economics include all 5 arms, token totals, and paired deltas.
      expect(report.economics.arms.shadowConviction.inputTokens).toBe(prepared.items.length * 1_500)
      expect(report.economics.arms.controlConviction.inputTokens).toBe(prepared.items.length * 1_100)
      expect(report.economics.pairedDeltas.shadowConvictionVsControlConviction.matchedBatches).toBe(1)
      expect(
        report.economics.arms.unfiltered.batchesPriced + report.economics.arms.unfiltered.batchesIdleFiltered,
      ).toBe(1)

      // Tampered SHA-256 on any of the three inputs must fail.
      await rejects(
        runScoreChartPairs({
          batchesPath,
          batchesSha256: '0'.repeat(64),
          receiptsPath,
          receiptsSha256: sha256(receiptsText),
          barsPath,
          barsSha256: sha256(barsText),
        }),
        /SHA-256 mismatch/,
      )
      await rejects(
        runScoreChartPairs({
          batchesPath,
          batchesSha256: sha256(batchesText),
          receiptsPath,
          receiptsSha256: '0'.repeat(64),
          barsPath,
          barsSha256: sha256(barsText),
        }),
        /SHA-256 mismatch/,
      )
      await rejects(
        runScoreChartPairs({
          batchesPath,
          batchesSha256: sha256(batchesText),
          receiptsPath,
          receiptsSha256: sha256(receiptsText),
          barsPath,
          barsSha256: '0'.repeat(64),
        }),
        /SHA-256 mismatch/,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('leaves unpublished results unknown and counts FAILED/INVALID/MISSING separately from abstentions', () => {
    const fx = buildSessionFixture([91])
    const { readBatch } = chartPairSessionReader(fx.header)
    const prepared = readBatch(fx.batches[0]!)!
    const bars = makeUniformBars(
      prepared.items.map((i) => i.symbol),
      fx.regularOpenAt,
      92,
      385,
      () => ({ open: 100, high: 100.1, low: 99.9, close: 100 }),
    )

    // 1. Empty receipts -> UNPUBLISHED, shadow netUsd null, missingReceipt === totalCandidates.
    const unpublished = scoreChartPairSession({
      header: fx.header,
      batches: fx.batches,
      receipts: [],
      bars,
    })
    expect(unpublished.studyStatus).toBe('UNPUBLISHED')
    expect(unpublished.coverage.shadowForward.missingReceipt).toBe(prepared.items.length)
    expect(unpublished.coverage.shadowForward.validAbstentionsConviction).toBe(0)
    expect(unpublished.economics.arms.shadowConviction.netUsd).toBeNull()
    expect(unpublished.economics.arms.shadowConviction.batchesMissingReceipt).toBe(1)
    expect(unpublished.economics.arms.controlConviction.netUsd).toBeNull()

    // 2. Mix of FAILED, INVALID_RESPONSE, and MISSING -> PARTIAL, never disguised as abstentions.
    const item0 = prepared.items[0]!
    const item1 = prepared.items[1]!
    const validFor1 = buildResponseForRequest(item1.candidate.request)
    const badMassResp = {
      ...validFor1,
      answers: {
        ...validFor1.answers,
        [V59_XENON_QUESTION_NAMES.tapeRegime]: {
          type: 'choice' as const,
          choice: 'orderly_directional',
          confidence: 0.5,
          probabilities: {
            orderly_directional: 0.2,
            tight_compression: 0.1,
            erratic_whipsaw: 0.1,
            climactic_exhaustion: 0.1,
          },
        },
      },
    }
    const partial = scoreChartPairSession({
      header: fx.header,
      batches: fx.batches,
      receipts: [
        makeShadowFailureReceipt(item0, 'forward', JevFailure.Timeout),
        makeShadowReceipt(item1, 'forward', badMassResp),
      ],
      bars,
    })
    expect(partial.studyStatus).toBe('UNPUBLISHED')
    expect(partial.coverage.shadowForward.failed).toBe(1)
    expect(partial.coverage.shadowForward.failedByReason['TIMEOUT']).toBe(1)
    expect(partial.coverage.shadowForward.invalidResponse).toBe(1)
    expect(partial.coverage.shadowForward.validAbstentionsConviction).toBe(0)
    expect(partial.economics.arms.shadowConviction.netUsd).toBeNull()

    // Verify PARTIAL when at least 1 candidate completes and another is missing/failed.
    const withOneCompleted = scoreChartPairSession({
      header: fx.header,
      batches: fx.batches,
      receipts: [
        makeShadowReceipt(item0, 'forward', buildResponseForRequest(item0.candidate.request)),
        makeShadowFailureReceipt(item1, 'forward', JevFailure.Timeout),
      ],
      bars,
    })
    expect(withOneCompleted.studyStatus).toBe('PARTIAL')
    expect(withOneCompleted.coverage.shadowForward.completed).toBe(1)
    expect(withOneCompleted.coverage.shadowForward.failed).toBe(1)
    expect(withOneCompleted.economics.arms.shadowConviction.batchesMissingReceipt).toBe(
      prepared.items.length > 2 ? 1 : 0,
    )
  })

  test('rejects control reuse, changed requestHash, bad wireOrderHash, tampered responseHash, stale score legend, duplicates, unknown requestId, and clock regression', () => {
    const fx = buildSessionFixture([91])
    const { readBatch } = chartPairSessionReader(fx.header)
    const prepared = readBatch(fx.batches[0]!)!
    const item = prepared.items[0]!
    const validShadowResp = buildResponseForRequest(item.candidate.request)
    const validReceipt = makeShadowReceipt(item, 'forward', validShadowResp)

    // Control requestHash reused on shadow receipt
    expect(() =>
      scoreChartPairSession({
        header: fx.header,
        batches: fx.batches,
        receipts: [{ ...validReceipt, requestHash: item.diagnostics.controlRequestHash }],
        bars: [],
      }),
    ).toThrow(/Reused control requestHash/)

    // Changed / stale shadow requestHash
    expect(() =>
      scoreChartPairSession({
        header: fx.header,
        batches: fx.batches,
        receipts: [{ ...validReceipt, requestHash: 'f'.repeat(64) }],
        bars: [],
      }),
    ).toThrow(/Stale or changed shadow requestHash/)

    // Unrecognized wireOrderHash
    expect(() =>
      scoreChartPairSession({
        header: fx.header,
        batches: fx.batches,
        receipts: [{ ...validReceipt, wireOrderHash: 'e'.repeat(64) }],
        bars: [],
      }),
    ).toThrow(/Unrecognized wireOrderHash/)

    // Tampered responseHash
    expect(() =>
      scoreChartPairSession({
        header: fx.header,
        batches: fx.batches,
        receipts: [{ ...validReceipt, responseHash: 'd'.repeat(64) }],
        bars: [],
      }),
    ).toThrow(/responseHash mismatch/)

    // Stale score legend on shadow receipt (even with recomputed responseHash) must be rejected.
    const origConv = validShadowResp.answers[V59_XENON_QUESTION_NAMES.directionalConviction] as Extract<
      V59XenonAnswer,
      { type: 'score' }
    >
    const craftedLegendResp = {
      ...validShadowResp,
      answers: {
        ...validShadowResp.answers,
        [V59_XENON_QUESTION_NAMES.directionalConviction]: {
          ...origConv,
          legend: {
            ...origConv.legend,
            '0': { what: 'stale control criterion', examples: ['old'] },
          },
        },
      },
    }
    expect(() =>
      scoreChartPairSession({
        header: fx.header,
        batches: fx.batches,
        receipts: [makeShadowReceipt(item, 'forward', craftedLegendResp)],
        bars: [],
      }),
    ).toThrow(/score legend disagrees/)

    // Duplicate (requestId, orientation)
    expect(() =>
      scoreChartPairSession({
        header: fx.header,
        batches: fx.batches,
        receipts: [validReceipt, validReceipt],
        bars: [],
      }),
    ).toThrow(/Duplicate shadow receipt/)

    // Unknown requestId
    expect(() =>
      scoreChartPairSession({
        header: fx.header,
        batches: fx.batches,
        receipts: [{ ...validReceipt, requestId: 'a'.repeat(64) }],
        bars: [],
      }),
    ).toThrow(/Unknown requestId/)

    // Clock regression
    expect(() =>
      scoreChartPairSession({
        header: fx.header,
        batches: fx.batches,
        receipts: [{ ...validReceipt, completedAt: new Date(Date.parse(validReceipt.startedAt) - 1000).toISOString() }],
        bars: [],
      }),
    ).toThrow(/clock regression/)
  })

  test('enforces causal entry at signalMinute+2, stop-limit gap reporting, bar hygiene, and coexisting-window dedup', () => {
    const fx = buildSessionFixture([90, 91])
    const { readBatch } = chartPairSessionReader(fx.header)
    const b0 = readBatch(fx.batches[0]!)!
    const sampleItem = b0.items[0]!
    const order = sampleItem.ctx.order
    const stop = Number(order.bracketMicros.stopPriceMicros) / 1e6
    const limit = Number(order.bracketMicros.stopLimitPriceMicros) / 1e6
    const long = order.side === 'LONG'
    const entryRef = 100

    // 1. Causal entry at signalMinute+2 (m=92), NOT signalMinute+1 (m=91).
    const minutesMap = new Map<number, { open: number; high: number; low: number; close: number; volume: number }>()
    minutesMap.set(91, { open: 500, high: 505, low: 495, close: 500, volume: 10_000 })
    for (let m = 92; m <= 385; m++) {
      minutesMap.set(m, { open: entryRef, high: entryRef + 0.1, low: entryRef - 0.1, close: entryRef, volume: 10_000 })
    }
    const mark = evaluateTradeLegMark(order, 90, minutesMap, fx.sessionDate, 385)
    expect(mark.ok).toBe(true)
    if (mark.ok) {
      expect(mark.entryMinute).toBe(92)
      expect(mark.entryUsd).toBeCloseTo(Math.floor(order.notionalUsd / entryRef) * entryRef, 2)
    }

    // 2. STOP_LIMIT_GAP_THROUGH marks unpriced and populates gapOpenMarkUsd separately.
    const gapMap = new Map(minutesMap)
    const gapPx = long ? limit * 0.95 : limit * 1.05
    gapMap.set(95, {
      open: gapPx,
      high: Math.max(gapPx, stop) + 0.1,
      low: Math.min(gapPx, stop) - 0.1,
      close: gapPx,
      volume: 10_000,
    })
    const gapMark = evaluateTradeLegMark(order, 90, gapMap, fx.sessionDate, 385)
    expect(gapMark.ok).toBe(false)
    if (!gapMark.ok) {
      expect(gapMark.reason).toBe('STOP_LIMIT_GAP_THROUGH')
      expect(gapMark.gapOpenMarkUsd).not.toBeNull()
    }

    // 3. Bar hygiene rejects duplicate, misaligned, and malformed OHLC while ignoring final: false.
    const openMs = Date.parse(fx.regularOpenAt)
    const baseBar: ShadowStudyBar = {
      symbol: 'QQQ',
      eventAt: new Date(openMs + 92 * 60_000).toISOString(),
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 1_000,
      final: true,
    }
    expect(
      indexSessionBars(
        [baseBar, { ...baseBar, final: false }],
        fx.sessionDate,
        fx.regularOpenAt,
        fx.regularCloseAt,
      ).barsBySymbol.get('QQQ')?.size,
    ).toBe(1)
    expect(() => indexSessionBars([baseBar, baseBar], fx.sessionDate, fx.regularOpenAt, fx.regularCloseAt)).toThrow(
      /Duplicate bar/,
    )
    expect(() =>
      indexSessionBars(
        [{ ...baseBar, eventAt: new Date(openMs + 92 * 60_000 + 5_000).toISOString() }],
        fx.sessionDate,
        fx.regularOpenAt,
        fx.regularCloseAt,
      ),
    ).toThrow(/Misaligned minute bar/)
    expect(() =>
      indexSessionBars([{ ...baseBar, low: 102 }], fx.sessionDate, fx.regularOpenAt, fx.regularCloseAt),
    ).toThrow(/Malformed OHLC bar/)

    // 4. Coexisting grace-minute entry batch at m=91 does NOT double-count position admitted at m=90.
    const bars = makeUniformBars(
      b0.items.map((i) => i.symbol),
      fx.regularOpenAt,
      91,
      385,
      () => ({ open: 100.2, high: 100.3, low: 100.1, close: 100.2 }),
    )
    const report = scoreChartPairSession({
      header: fx.header,
      batches: fx.batches,
      receipts: [],
      bars,
    })
    expect(report.economics.arms.unfiltered.batchesTotal).toBe(2)
    expect(report.economics.arms.unfiltered.skippedCoexistingLegs).toBeGreaterThan(0)
    expect(report.economics.arms.unfiltered.batches[1]!.skippedCoexistingSymbols.length).toBeGreaterThan(0)

    // 5. Excursion simultaneous touch is AMBIGUOUS.
    const ambigMap = new Map([[92, { open: 100, high: 105, low: 95, close: 100, volume: 1_000 }]])
    expect(evaluateExcursion30m('LONG', 102, 98, 92, ambigMap)).toBe('AMBIGUOUS')
  })

  test('reports negative skill on inverted predictions and counts each sessionDate once in multi-session rollup', () => {
    const inverted = summarizeBinaryCalibration([
      { predicted: 0.9, label: 0 },
      { predicted: 0.8, label: 0 },
      { predicted: 0.1, label: 1 },
      { predicted: 0.2, label: 1 },
    ])
    expect(inverted.brierSkillScore!).toBeLessThan(0)
    expect(inverted.rocAuc).toBe(0)

    const fx = buildSessionFixture([91])
    const { readBatch } = chartPairSessionReader(fx.header)
    const prepared = readBatch(fx.batches[0]!)!
    const bars = makeUniformBars(
      prepared.items.map((i) => i.symbol),
      fx.regularOpenAt,
      92,
      385,
      () => ({ open: 100.2, high: 100.3, low: 100.1, close: 100.2 }),
    )
    const day1 = scoreChartPairSession({ header: fx.header, batches: fx.batches, receipts: [], bars })
    const day2: ChartPairSessionReport = { ...day1, sessionDate: '2026-09-08' }
    const rollup = summarizeChartPairSessions([day2, day1])
    expect(rollup.sessionCount).toBe(2)
    expect(rollup.sessionDates).toEqual([day1.sessionDate, '2026-09-08'])
    expect(rollup.unpublishedSessionCount).toBe(2)
    expect(rollup.arms.shadowConviction.netUsd).toBeNull()
    expect(() => summarizeChartPairSessions([day1, day1])).toThrow(/Duplicate sessionDate/)
  })

  test('tracks control FAILED/UNATTEMPTED and shadowReversed failures separately from abstentions and keeps studyStatus non-COMPLETE', () => {
    const fx = buildSessionFixture([91])
    const { plan, observedAt } = fx.plans[0]!
    const { readBatch } = chartPairSessionReader(fx.header)
    const prepared = readBatch(fx.batches[0]!)!
    const sym0 = prepared.items[0]!.symbol
    const sym1 = prepared.items[1]!.symbol
    fx.batches[0]!['result'] = makeControlBatchResult(plan, observedAt, (symbol, request) => {
      if (symbol === sym0) return { kind: 'FAILED', failure: JevFailure.Timeout }
      if (symbol === sym1) return { kind: 'UNATTEMPTED' }
      return { kind: 'RECEIVED', response: buildResponseForRequest(request) }
    })

    const receipts: ShadowChartReceipt[] = []
    prepared.items.forEach((item, idx) => {
      receipts.push(makeShadowReceipt(item, 'forward', buildResponseForRequest(item.candidate.request)))
      receipts.push(
        idx === 0
          ? makeShadowFailureReceipt(item, 'reversed', JevFailure.Timeout)
          : makeShadowReceipt(item, 'reversed', buildResponseForRequest(item.reversed.request)),
      )
    })
    const bars = makeUniformBars(
      prepared.items.map((i) => i.symbol),
      fx.regularOpenAt,
      92,
      385,
      () => ({ open: 100.2, high: 100.3, low: 100.1, close: 100.2 }),
    )
    const report = scoreChartPairSession({
      header: fx.header,
      batches: fx.batches,
      receipts,
      bars,
    })
    expect(report.studyStatus).toBe('PARTIAL')
    expect(report.coverage.control.failed).toBe(1)
    expect(report.coverage.control.failedByReason['TIMEOUT']).toBe(1)
    expect(report.coverage.control.unattempted).toBe(1)
    expect(report.coverage.control.validAbstentionsConviction).toBe(0)
    expect(report.coverage.shadowReversed.failed).toBe(1)
    expect(report.coverage.shadowReversed.failedByReason['TIMEOUT']).toBe(1)
  })

  test('CLI score-chart-pairs writes mode 0o600 JSON and refuses to overwrite an existing output file', () => {
    const fx = buildSessionFixture([91])
    const { readBatch } = chartPairSessionReader(fx.header)
    const prepared = readBatch(fx.batches[0]!)!
    const bars = makeUniformBars(
      prepared.items.map((i) => i.symbol),
      fx.regularOpenAt,
      92,
      385,
      () => ({ open: 100.2, high: 100.3, low: 100.1, close: 100.2 }),
    )
    const dir = mkdtempSync(join(tmpdir(), 'bayn-pair-score-cli-'))
    try {
      const batchesText = [fx.header, ...fx.batches].map((v) => JSON.stringify(v)).join('\n') + '\n'
      const receiptsText = ''
      const barsText = bars.map((v) => JSON.stringify(v)).join('\n') + '\n'
      const batchesPath = join(dir, 'batches.ndjson')
      const receiptsPath = join(dir, 'receipts.ndjson')
      const barsPath = join(dir, 'bars.ndjson')
      const outPath = join(dir, 'out.json')
      writeFileSync(batchesPath, batchesText, { mode: 0o600 })
      writeFileSync(receiptsPath, receiptsText, { mode: 0o600 })
      writeFileSync(barsPath, barsText, { mode: 0o600 })

      const args = [
        'tools/jev/autoresearch/cli.ts',
        'score-chart-pairs',
        batchesPath,
        sha256(batchesText),
        receiptsPath,
        sha256(receiptsText),
        barsPath,
        sha256(barsText),
        outPath,
      ]
      const first = spawnSync('bun', args, { encoding: 'utf8' })
      expect(first.status).toBe(0)
      expect(statSync(outPath).mode & 0o777).toBe(0o600)
      const parsed = JSON.parse(readFileSync(outPath, 'utf8')) as Record<string, unknown>
      expect(parsed['schemaVersion']).toBe('bayn.jev-chart-pair-score.v1')
      expect(parsed['grantsLiveCapitalAuthority']).toBe(false)
      expect(parsed['studyStatus']).toBe('UNPUBLISHED')

      const second = spawnSync('bun', args, { encoding: 'utf8' })
      expect(second.status).not.toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('fails closed on strict score expectation mismatch while preserving usage tokens and invariance accounting', () => {
    const fx = buildSessionFixture([91])
    const { plan, observedAt } = fx.plans[0]!
    const { readBatch } = chartPairSessionReader(fx.header)
    const prepared = readBatch(fx.batches[0]!)!
    fx.batches[0]!['result'] = makeControlBatchResult(plan, observedAt, (_symbol, request) => ({
      kind: 'RECEIVED',
      response: buildResponseForRequest(request, { inputTokens: 1_100, outputTokens: 80 }),
    }))
    const bars = makeUniformBars(
      prepared.items.map((i) => i.symbol),
      fx.regularOpenAt,
      92,
      385,
      () => ({ open: 100.2, high: 100.3, low: 100.1, close: 100.2 }),
    )

    const receipts: ShadowChartReceipt[] = []
    prepared.items.forEach((item, idx) => {
      if (idx === 0) {
        const base = buildResponseForRequest(item.candidate.request, { inputTokens: 1_400, outputTokens: 95 })
        const conv = base.answers[V59_XENON_QUESTION_NAMES.directionalConviction] as Extract<
          V59XenonAnswer,
          { type: 'score' }
        >
        // True expectation for {0:0.05, 1:0.05, 2:0.1, 3:0.4, 4:0.4} is 3.05; score 2.5 fails strict bounds.
        const badScoreResp = {
          ...base,
          answers: {
            ...base.answers,
            [V59_XENON_QUESTION_NAMES.directionalConviction]: {
              ...conv,
              score: 2.5,
              probabilities: { '0': 0.05, '1': 0.05, '2': 0.1, '3': 0.4, '4': 0.4 },
            },
          },
        }
        receipts.push(makeShadowReceipt(item, 'forward', badScoreResp))
      } else {
        receipts.push(
          makeShadowReceipt(
            item,
            'forward',
            buildResponseForRequest(item.candidate.request, { inputTokens: 1_400, outputTokens: 95 }),
          ),
        )
      }
      receipts.push(makeShadowReceipt(item, 'reversed', buildResponseForRequest(item.reversed.request)))
    })

    const report = scoreChartPairSession({
      header: fx.header,
      batches: fx.batches,
      receipts,
      bars,
    })

    expect(report.studyStatus).toBe('PARTIAL')
    const failedCand = report.candidates[0]!
    expect(failedCand.shadowForward.status).toBe('INVALID_RESPONSE')
    expect(failedCand.shadowForward.invalidReason).toBe('SCORE_EXPECTATION_MISMATCH')
    expect(failedCand.shadowForward.convictionDecision).toBeNull()
    expect(failedCand.shadowForward.vetoOnlyDecision).toBeNull()
    expect(failedCand.shadowForward.inputTokens).toBe(1_400)
    expect(failedCand.shadowForward.outputTokens).toBe(95)

    expect(report.coverage.shadowForward.invalidResponse).toBe(1)
    expect(report.coverage.shadowForward.invalidByReason['SCORE_EXPECTATION_MISMATCH']).toBe(1)
    expect(report.coverage.shadowForward.validAbstentionsConviction).toBe(
      prepared.items.length - 1 === 0
        ? 0
        : report.coverage.shadowForward.completed - report.coverage.shadowForward.admittedConviction,
    )
    expect(report.economics.arms.shadowConviction.failedLegs).toBeGreaterThanOrEqual(1)
    expect(report.economics.arms.shadowConviction.inputTokens).toBe(prepared.items.length * 1_400)
    expect(report.economics.arms.shadowConviction.batches[0]!.admittedSymbols).not.toContain(failedCand.symbol)
    expect(report.calibration.shadowForward.allResolvedExcursions.count).toBeLessThan(prepared.items.length)
    expect(report.choiceOrderInvariance.failedOrInvalidPairs).toBe(1)
    expect(report.choiceOrderInvariance.incompletePairs).toBe(1)
    expect(report.choiceOrderInvariance.missingReceiptPairs).toBe(0)
  })

  test('fails closed on committed abandoned control and shadow NO_RETAINED_RECEIPT without disguising them as abstentions', () => {
    const fx = buildSessionFixture([91])
    const { plan, observedAt } = fx.plans[0]!
    const { readBatch } = chartPairSessionReader(fx.header)
    const prepared = readBatch(fx.batches[0]!)!
    const sym0 = prepared.items[0]!.symbol
    fx.batches[0]!['result'] = makeControlBatchResult(plan, observedAt, (symbol, request) =>
      symbol === sym0 ? { kind: 'ABANDONED' } : { kind: 'RECEIVED', response: buildResponseForRequest(request) },
    )

    const receipts: ShadowChartReceipt[] = []
    prepared.items.forEach((item, idx) => {
      receipts.push(
        idx === 0
          ? makeShadowNoRetainedReceipt(item, 'forward')
          : makeShadowReceipt(item, 'forward', buildResponseForRequest(item.candidate.request)),
      )
      receipts.push(makeShadowReceipt(item, 'reversed', buildResponseForRequest(item.reversed.request)))
    })

    const bars = makeUniformBars(
      prepared.items.map((i) => i.symbol),
      fx.regularOpenAt,
      92,
      385,
      () => ({ open: 100.2, high: 100.3, low: 100.1, close: 100.2 }),
    )

    const report = scoreChartPairSession({
      header: fx.header,
      batches: fx.batches,
      receipts,
      bars,
    })

    expect(report.studyStatus).toBe('PARTIAL')
    expect(report.candidates[0]!.control.status).toBe('NO_RETAINED_RECEIPT')
    expect(report.candidates[0]!.shadowForward.status).toBe('NO_RETAINED_RECEIPT')
    expect(report.coverage.control.noRetainedReceipt).toBe(1)
    expect(report.coverage.shadowForward.noRetainedReceipt).toBe(1)
    expect(report.coverage.control.missingReceipt).toBe(0)
    expect(report.coverage.shadowForward.missingReceipt).toBe(0)
    expect(report.coverage.control.validAbstentionsConviction).toBe(
      report.coverage.control.completed - report.coverage.control.admittedConviction,
    )
    expect(report.economics.arms.controlConviction.batchesMissingReceipt).toBe(0)
    expect(report.economics.arms.shadowConviction.batchesMissingReceipt).toBe(0)
    expect(report.economics.arms.controlConviction.batches[0]!.admittedSymbols).not.toContain(sym0)
    expect(report.economics.arms.shadowConviction.batches[0]!.admittedSymbols).not.toContain(sym0)
    expect(report.economics.arms.controlConviction.failedLegs).toBe(1)
    expect(report.economics.arms.shadowConviction.failedLegs).toBe(1)
    expect(report.choiceOrderInvariance.failedOrInvalidPairs).toBe(1)
  })
})
