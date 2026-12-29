import { describe, expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { canonicalHashV1Result } from '../hash'
import { strictParseOptions } from '../schemas'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } from './batch'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { prepareEntryInferenceInput, type EntryInferenceInput } from './entry-inference-input'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { candidateJevProtocolV60Document } from './protocol'
import { v59EquityPolicyHash, v60EquityPolicyHash } from './protocol-schema'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import {
  prepareJevTradingSignalBatch,
  reproduceJevRequestFromObservation,
  reproduceJevTradingSignalBatchEvidence,
  xenonV59RequestFromObservation,
} from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import { lintV59XenonJevRequest, v59XenonJevPolicyHash, type V59XenonJevRequest } from './v59-xenon-jev-questions'
import type { XenonMarketContext } from './xenon-market-context'
import { xenonEntryOrdersWithFeatures } from './xenon-signals'
import type { XenonTapeContext } from './xenon-tape-context'
import {
  buildV60ObservedObservation,
  v60ObservedOnFlags,
  type BuildV60ObservedObservationOptions,
} from './xenon-v60-context.test-support'

type MutableEntryInput = {
  protocol: EntryInferenceInput['protocol']
  chartSource: {
    symbol: string
    windowEndAt: string
    bars: {
      minuteBeforeWindowEnd: number
      open: number
      high: number
      low: number
      close: number
      volume: number
    }[]
  }
  numericalState: {
    session: Record<string, unknown>
    webullContext: unknown
    macro?: unknown
    candidate: Record<string, unknown> & {
      bars1m: Record<string, unknown>[]
      returnsBps: Record<string, number | null>
      priceWindow: Record<string, unknown>
      quote: Record<string, unknown> | null
      latestTrade: Record<string, unknown> | null
      minuteLogReturnVolatilityBps: number | null
      recent15mVolumeToPrior15m: number | null
    }
    xenonCandidate: {
      tag: string
      side: 'LONG' | 'SHORT'
      visibleSessionVwap: number[]
      featureInputs: {
        tag: string
        side: 'LONG' | 'SHORT'
        observedMarket?: unknown
        marketContext: {
          webullBarDirection: XenonMarketContext['webullBarDirection']
          webullCloseVsIex: XenonMarketContext['webullCloseVsIex']
          webullBarAgreement: XenonMarketContext['webullBarAgreement']
          benchmarkRegime: XenonMarketContext['benchmarkRegime']
        }
        tapeContext: {
          mediumWindowPath: XenonTapeContext['mediumWindowPath']
          shortWindowPath: XenonTapeContext['shortWindowPath']
          latestMoveVsVolatility: XenonTapeContext['latestMoveVsVolatility']
          priceRangeLocation: XenonTapeContext['priceRangeLocation']
          volumeParticipation: XenonTapeContext['volumeParticipation']
          windowCoverage: XenonTapeContext['windowCoverage']
          quoteBalance: XenonTapeContext['quoteBalance']
          latestPrintVsQuote: XenonTapeContext['latestPrintVsQuote']
        }
      }
    }
  }
}

const cloneInput = (input: EntryInferenceInput): MutableEntryInput =>
  structuredClone(input) as unknown as MutableEntryInput

const expectBothReject = (input: unknown, messageSubstring?: string) => {
  const direct = buildV59XenonJevRequestFromEntryInput(input as EntryInferenceInput)
  expect(Result.isFailure(direct)).toBe(true)
  if (messageSubstring !== undefined && Result.isFailure(direct)) {
    expect(direct.failure.message).toContain(messageSubstring)
  }
  const ingress = prepareEntryInferenceInput(input)
  expect(Result.isFailure(ingress)).toBe(true)
}

const buildRollingAmdInput = (overrides: Partial<BuildV60ObservedObservationOptions> = {}) => {
  const scenario = buildV60ObservedObservation({
    protocol: candidateJevProtocolV60Document,
    spyReturnBps: 20,
    webullBar: { open: '100.00', high: '102.00', low: '99.50', close: '101.50', volume: '25000' },
    ...overrides,
  })
  const contexts = Result.getOrThrow(
    xenonEntryOrdersWithFeatures(scenario.owned.verified, { graceMinutes: 2, featureFlags: v60ObservedOnFlags }),
  )
  const amdCtx = contexts.find((entry) => entry.order.symbol === 'AMD')!
  expect(amdCtx).toBeDefined()
  const prepared = Result.getOrThrow(xenonV59RequestFromObservation(scenario.owned.verified, amdCtx))
  return { scenario, contexts, amdCtx, prepared }
}

const buildCompletedBatch = async (scenario: ReturnType<typeof buildV60ObservedObservation>) => {
  const prepared = Result.getOrThrow(
    prepareJevTradingSignalBatch(scenario.owned, scenario.expiresAt, JevBatchPlanVersion.V8, {
      featureFlags: v60ObservedOnFlags,
    }),
  )
  const { plan } = prepared
  const startedMs = Date.parse(scenario.observedAt)
  const builtBySymbol = new Map<
    string,
    ReturnType<typeof buildV59XenonJevRequestFromEntryInput> extends Result.Result<infer T, infer _E> ? T : never
  >()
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
        builtBySymbol.set(candidate.symbol, built)
        const v59Req = built.jevRequest as V59XenonJevRequest
        const response = makeV59Response(v59Req, {
          catalyst: 0.9,
          excursion: 0.88,
          exhaustionChase: 0.05,
          adverseReversal: 0.05,
          brokenTape: 0.04,
          scoreProbs: { '0': 0.01, '1': 0.02, '2': 0.1, '3': 0.45, '4': 0.42 },
        })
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
    plan,
    batchResult,
    decidedAt,
    builtBySymbol,
    evidence: {
      observation: scenario.observationPayload,
      batchPlan: JSON.parse(JSON.stringify(plan)) as typeof plan,
      batchResult,
      decidedAt,
    },
  }
}

describe('V60 entry request proof for marketContext and tapeContext', () => {
  test('rejects forged webullCloseVsIex, webullBarAgreement, and paired UNAVAILABLE claims against contemporaneous IEX', () => {
    const { prepared } = buildRollingAmdInput()
    const baseMarket = prepared.input.numericalState['xenonCandidate'] as {
      featureInputs: { marketContext: XenonMarketContext }
    }
    expect(baseMarket.featureInputs.marketContext).toEqual({
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
      webullBarAgreement: 'AGREES',
      benchmarkRegime: 'STRONG_TAILWIND',
    })

    for (const forgedCloseVsIex of ['ALIGNED', 'ADVERSE_DIVERGENCE'] as const) {
      const copy = cloneInput(prepared.input)
      copy.numericalState.xenonCandidate.featureInputs.marketContext.webullCloseVsIex = forgedCloseVsIex
      expectBothReject(copy, 'Market context differs')
    }

    for (const forgedAgreement of ['MIXED', 'OPPOSES'] as const) {
      const copy = cloneInput(prepared.input)
      copy.numericalState.xenonCandidate.featureInputs.marketContext.webullBarAgreement = forgedAgreement
      expectBothReject(copy, 'Market context differs')
    }

    // Blanking both fields while the contemporaneous IEX bar is present must fail.
    const blankedPair = cloneInput(prepared.input)
    blankedPair.numericalState.xenonCandidate.featureInputs.marketContext.webullCloseVsIex = 'UNAVAILABLE'
    blankedPair.numericalState.xenonCandidate.featureInputs.marketContext.webullBarAgreement = 'UNAVAILABLE'
    expectBothReject(blankedPair, 'Market context differs')

    // Mutating the chart's final IEX bar close invalidates marketContext.
    const mutatedClose = cloneInput(prepared.input)
    const lastBar = mutatedClose.chartSource.bars.at(-1)!
    lastBar.close = 101.51
    lastBar.high = Math.max(lastBar.high, lastBar.close)
    mutatedClose.numericalState.candidate.bars1m.at(-1)!['close'] = lastBar.close
    mutatedClose.numericalState.candidate.bars1m.at(-1)!['high'] = lastBar.high
    expectBothReject(mutatedClose, 'Market context differs')

    // Deleting session.observedAt and blanking Webull claims must fail closed.
    const missingObservedAt = cloneInput(prepared.input)
    delete missingObservedAt.numericalState.session['observedAt']
    missingObservedAt.numericalState.xenonCandidate.featureInputs.marketContext = {
      webullBarDirection: 'UNAVAILABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'STRONG_TAILWIND',
    }
    expectBothReject(missingObservedAt)
  })

  test('preserves valid sparse trailing IEX gap while rejecting fabricated cross-market and path claims on it', () => {
    const { prepared } = buildRollingAmdInput()
    const trailingGap = cloneInput(prepared.input)
    trailingGap.chartSource.bars.pop()
    trailingGap.numericalState.candidate.bars1m.pop()
    trailingGap.numericalState.xenonCandidate.visibleSessionVwap.pop()
    trailingGap.numericalState.xenonCandidate.featureInputs.marketContext = {
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'STRONG_TAILWIND',
    }
    trailingGap.numericalState.xenonCandidate.featureInputs.tapeContext = {
      mediumWindowPath: 'UNAVAILABLE',
      shortWindowPath: 'UNAVAILABLE',
      latestMoveVsVolatility: 'UNAVAILABLE',
      priceRangeLocation: 'UNAVAILABLE',
      volumeParticipation: 'UNAVAILABLE',
      windowCoverage: 'UNAVAILABLE',
      quoteBalance: 'ASK_HEAVY',
      latestPrintVsQuote: 'INSIDE_SPREAD',
    }

    const ok = buildV59XenonJevRequestFromEntryInput(trailingGap as unknown as EntryInferenceInput)
    expect(Result.isSuccess(ok)).toBe(true)

    const forgedCrossMarket = structuredClone(trailingGap)
    forgedCrossMarket.numericalState.xenonCandidate.featureInputs.marketContext.webullCloseVsIex = 'ALIGNED'
    forgedCrossMarket.numericalState.xenonCandidate.featureInputs.marketContext.webullBarAgreement = 'AGREES'
    expectBothReject(forgedCrossMarket, 'Market context differs')

    const forgedPath = structuredClone(trailingGap)
    forgedPath.numericalState.xenonCandidate.featureInputs.tapeContext.shortWindowPath = 'UP_FOLLOW_THROUGH'
    expectBothReject(forgedPath, 'Tape context differs')
  })

  test('rejects tampering with any of the 8 tapeContext fields and any independent candidate mutation', () => {
    const { prepared } = buildRollingAmdInput()
    const tapeMutations: readonly [keyof XenonTapeContext, XenonTapeContext[keyof XenonTapeContext]][] = [
      ['mediumWindowPath', 'DOWN_FOLLOW_THROUGH'],
      ['shortWindowPath', 'DOWN_REVERSED_UP'],
      ['latestMoveVsVolatility', 'FLAT'],
      ['priceRangeLocation', 'LOWER_THIRD'],
      ['volumeParticipation', 'SURGING'],
      ['windowCoverage', 'SPARSE'],
      ['quoteBalance', 'BID_DOMINANT'],
      ['latestPrintVsQuote', 'ABOVE_ASK'],
    ]
    for (const [field, value] of tapeMutations) {
      const copy = cloneInput(prepared.input)
      ;(copy.numericalState.xenonCandidate.featureInputs.tapeContext as Record<string, unknown>)[field] = value
      expectBothReject(copy, 'Tape context differs')
    }

    const candidateMutations: readonly ((copy: MutableEntryInput) => void)[] = [
      (copy) => {
        copy.numericalState.candidate.returnsBps['1'] = -10
      },
      (copy) => {
        copy.numericalState.candidate.returnsBps['5'] = -20
      },
      (copy) => {
        copy.numericalState.candidate.returnsBps['15'] = -30
      },
      (copy) => {
        copy.numericalState.candidate.returnsBps['30'] = -40
      },
      (copy) => {
        copy.numericalState.candidate.quote = {
          ...copy.numericalState.candidate.quote!,
          bidSize: 5_000,
          askSize: 100,
        }
      },
      (copy) => {
        copy.numericalState.candidate.quote = {
          ...copy.numericalState.candidate.quote!,
          ageMs: 999_999,
        }
      },
      (copy) => {
        copy.numericalState.candidate.latestTrade = {
          ...copy.numericalState.candidate.latestTrade!,
          price: 999,
        }
      },
      (copy) => {
        copy.numericalState.candidate.latestTrade = null
      },
      (copy) => {
        copy.numericalState.candidate.latestTrade = {
          ...copy.numericalState.candidate.latestTrade!,
          ageMs: 999_999,
        }
      },
      (copy) => {
        copy.numericalState.candidate.priceWindow['observedBarCount'] = 29
      },
      (copy) => {
        copy.numericalState.candidate.priceWindow['expectedBarCount'] = 31
      },
      (copy) => {
        copy.numericalState.candidate.priceWindow['missingMinuteAt'] = ['2026-09-04T16:10:00.000Z']
      },
      (copy) => {
        copy.numericalState.candidate.priceWindow['rangeLow'] = 100.9
        copy.numericalState.candidate.priceWindow['rangeHigh'] = 105.0
      },
      (copy) => {
        copy.numericalState.candidate.priceWindow['totalVolume'] = 0
      },
      (copy) => {
        copy.numericalState.candidate.minuteLogReturnVolatilityBps = 1_000
      },
      (copy) => {
        copy.numericalState.candidate.recent15mVolumeToPrior15m = 5
      },
    ]

    for (const mutate of candidateMutations) {
      const copy = cloneInput(prepared.input)
      mutate(copy)
      expectBothReject(copy, 'Tape context differs')
    }
  })

  test('preserves legitimate opening LONG/SHORT, rolling SHORT, internal sparse bars, and valid missingness', () => {
    // Opening (minute 1) with openingHistory, LONG F1_DIR_SEMI + SHORT F1_MEGA_HEDGE
    const opening = buildV60ObservedObservation({
      protocol: candidateJevProtocolV60Document,
      minute: 1,
      spyReturnBps: 15,
      webullBar: { symbol: 'AMD', open: '100.00', high: '102.00', low: '99.50', close: '101.50', volume: '25000' },
      shortAllowed: true,
    })
    const openBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(opening.owned, opening.expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: v60ObservedOnFlags,
      }),
    )
    const openContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(opening.owned.verified, { graceMinutes: 2, featureFlags: v60ObservedOnFlags }),
    )
    const longOpen = openContexts.find((c) => c.order.symbol === 'AMD' && c.order.side === 'LONG')
    const shortOpen = openContexts.find((c) => c.order.side === 'SHORT')
    expect(longOpen).toBeDefined()
    expect(shortOpen).toBeDefined()
    expect(
      Result.isSuccess(
        reproduceJevTradingSignalBatchEvidence(opening.observationPayload, openBatch.plan, {
          featureFlags: v60ObservedOnFlags,
        }),
      ),
    ).toBe(true)

    const shortOpenReq = Result.getOrThrow(xenonV59RequestFromObservation(opening.owned.verified, shortOpen!))
    expect(Result.isSuccess(buildV59XenonJevRequestFromEntryInput(shortOpenReq.input))).toBe(true)
    const forgedShortOpen = cloneInput(shortOpenReq.input)
    forgedShortOpen.numericalState.xenonCandidate.featureInputs.tapeContext.quoteBalance = 'BID_DOMINANT'
    expectBothReject(forgedShortOpen, 'Tape context differs')

    const longOpenReq = Result.getOrThrow(xenonV59RequestFromObservation(opening.owned.verified, longOpen!))
    expect(Result.isSuccess(buildV59XenonJevRequestFromEntryInput(longOpenReq.input))).toBe(true)
    const forgedLongOpen = cloneInput(longOpenReq.input)
    forgedLongOpen.numericalState.xenonCandidate.featureInputs.marketContext.webullCloseVsIex = 'ADVERSE_DIVERGENCE'
    expectBothReject(forgedLongOpen, 'Market context differs')

    // Rolling SHORT (minute 180, negative returns)
    const rollingShort = buildV60ObservedObservation({
      protocol: candidateJevProtocolV60Document,
      minute: 180,
      spyReturnBps: -20,
      webullBar: { symbol: 'AMD', open: '100.00', high: '100.10', low: '98.50', close: '98.80', volume: '25000' },
      retFor: (symbol) => (symbol === 'AMD' ? -95 : symbol === 'MSFT' ? -85 : symbol === 'QQQ' ? -35 : -15),
      shortAllowed: true,
    })
    const shortContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(rollingShort.owned.verified, { graceMinutes: 2, featureFlags: v60ObservedOnFlags }),
    )
    const shortAmd = shortContexts.find((c) => c.order.symbol === 'AMD' && c.order.side === 'SHORT')!
    expect(shortAmd).toBeDefined()
    const shortAmdReq = Result.getOrThrow(xenonV59RequestFromObservation(rollingShort.owned.verified, shortAmd))
    const shortAmdBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(shortAmdReq.input))
    expect(
      (shortAmdBuilt.jevRequest.state as { candidate: { marketContext: XenonMarketContext } }).candidate.marketContext,
    ).toEqual({
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
      webullBarAgreement: 'OPPOSES',
      benchmarkRegime: 'STRONG_TAILWIND',
    })
    const forgedShortClose = cloneInput(shortAmdReq.input)
    forgedShortClose.numericalState.xenonCandidate.featureInputs.marketContext.webullCloseVsIex = 'ADVERSE_DIVERGENCE'
    expectBothReject(forgedShortClose, 'Market context differs')

    // Internal sparse bars (omit minutes 165 and 166)
    const sparse = buildRollingAmdInput({ missingMinutes: [165, 166] })
    const sparseBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(sparse.prepared.input))
    expect(
      (sparseBuilt.jevRequest.state as { candidate: { tapeContext: XenonTapeContext } }).candidate.tapeContext
        .windowCoverage,
    ).toBe('SPARSE')
    const forgedComplete = cloneInput(sparse.prepared.input)
    forgedComplete.numericalState.xenonCandidate.featureInputs.tapeContext.windowCoverage = 'COMPLETE'
    expectBothReject(forgedComplete, 'Tape context differs')

    // Valid missingness (no Webull bar, no SPY macro)
    const missing = buildRollingAmdInput({ webullBar: undefined, includeSpy: false })
    const missingBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(missing.prepared.input))
    expect(
      (missingBuilt.jevRequest.state as { candidate: { marketContext: XenonMarketContext } }).candidate.marketContext,
    ).toEqual({
      webullBarDirection: 'UNAVAILABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'UNAVAILABLE',
    })
    const forgedMissingWebull = cloneInput(missing.prepared.input)
    forgedMissingWebull.numericalState.xenonCandidate.featureInputs.marketContext.webullBarDirection = 'FAVORABLE'
    expectBothReject(forgedMissingWebull, 'Market context differs')
  })

  test('proves compact builder and cold replay reject material and coordinated mutations on a funded V60 entry target', async () => {
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('5845dbd8e1d26194ef1cc22a4309a5c0e34a6ffc97e223a7a386658f8387b056')

    const scenario = buildV60ObservedObservation({
      protocol: candidateJevProtocolV60Document,
      spyReturnBps: 20,
      webullBar: { symbol: 'AMD', open: '100.00', high: '102.00', low: '99.50', close: '101.50', volume: '25000' },
    })
    const completed = await buildCompletedBatch(scenario)
    for (const built of completed.builtBySymbol.values()) {
      expect(lintV59XenonJevRequest(built.jevRequest)).toEqual([])
      expect(built.policyHash).toBe(v59XenonJevPolicyHash)
    }

    const target = Result.getOrThrow(decideJevEntry(completed.evidence, { featureFlags: v60ObservedOnFlags }))
    expect(target.selectedSymbols).toContain('AMD')
    const coldTarget = JSON.parse(JSON.stringify(target)) as Record<string, unknown>
    expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(coldTarget))).toBe(
      true,
    )

    const amdPlanEntry = completed.plan.candidates.find(
      (c): c is Extract<typeof c, { status: JevCandidatePlanStatus.Requested }> =>
        c.status === JevCandidatePlanStatus.Requested && c.symbol === 'AMD',
    )!
    expect(
      Result.isSuccess(
        reproduceJevRequestFromObservation(amdPlanEntry.request, scenario.observationPayload, {
          featureFlags: v60ObservedOnFlags,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isSuccess(
        reproduceJevTradingSignalBatchEvidence(scenario.observationPayload, completed.plan, {
          featureFlags: v60ObservedOnFlags,
        }),
      ),
    ).toBe(true)

    // Mutated marketContext, tapeContext, and coordinated candidate+tapeContext cannot survive cold replay.
    const mutateAmdRequest = (fn: (req: MutableEntryInput) => void) => {
      const cloned = structuredClone(amdPlanEntry.request) as unknown as {
        request: MutableEntryInput
      }
      fn(cloned.request)
      return cloned as unknown as typeof amdPlanEntry.request
    }

    const reqForgedMarket = mutateAmdRequest((r) => {
      r.numericalState.xenonCandidate.featureInputs.marketContext.webullCloseVsIex = 'ADVERSE_DIVERGENCE'
    })
    const reqForgedTape = mutateAmdRequest((r) => {
      r.numericalState.xenonCandidate.featureInputs.tapeContext.quoteBalance = 'BID_DOMINANT'
    })
    const reqCoordinated = mutateAmdRequest((r) => {
      r.numericalState.candidate.quote = {
        ...r.numericalState.candidate.quote!,
        bidSize: 5_000,
        askSize: 100,
      }
      r.numericalState.xenonCandidate.featureInputs.tapeContext.quoteBalance = 'BID_DOMINANT'
    })
    const rehashRequest = (req: typeof amdPlanEntry.request) => {
      const requestHash = Result.getOrThrow(canonicalHashV1Result(req.request))
      const { requestId: _rid, ...rest } = req
      const material = { ...rest, requestHash }
      return {
        ...material,
        requestId: Result.getOrThrow(canonicalHashV1Result(material)),
      }
    }
    const rehashPlan = (plan: Record<string, unknown>) => {
      const copy = structuredClone(plan)
      delete copy['batchId']
      return { ...copy, batchId: Result.getOrThrow(canonicalHashV1Result(copy)) }
    }

    for (const [label, mutatedReq] of [
      ['forged-market', reqForgedMarket],
      ['forged-tape', reqForgedTape],
      ['coordinated-candidate-and-tape', reqCoordinated],
    ] as const) {
      if (label !== 'coordinated-candidate-and-tape') {
        expectBothReject(mutatedReq.request)
      }

      // Un-rehashed plan mutation fails batch replay and cold target decode.
      const mutatedPlan = structuredClone(completed.plan) as unknown as {
        candidates: { symbol: string; status: string; request?: unknown }[]
      }
      const idx = mutatedPlan.candidates.findIndex((c) => c.symbol === 'AMD')
      mutatedPlan.candidates[idx]!.request = mutatedReq
      expect(
        Result.isFailure(
          reproduceJevTradingSignalBatchEvidence(scenario.observationPayload, mutatedPlan, {
            featureFlags: v60ObservedOnFlags,
          }),
        ),
      ).toBe(true)
      const mutatedTarget = structuredClone(coldTarget) as {
        evidence: { batchPlan: typeof mutatedPlan }
      }
      mutatedTarget.evidence.batchPlan = mutatedPlan
      expect(
        Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(mutatedTarget)),
      ).toBe(true)

      // Recomputing requestHash/requestId/batchId after mutation still fails cold replay
      // because the reproduced observation is the single source of truth.
      const rehashedReq = rehashRequest(mutatedReq)
      expect(
        Result.isFailure(
          reproduceJevRequestFromObservation(rehashedReq, scenario.observationPayload, {
            featureFlags: v60ObservedOnFlags,
          }),
        ),
      ).toBe(true)
      const rehashedPlan = structuredClone(completed.plan) as unknown as Record<string, unknown> & {
        candidates: { symbol: string; request?: unknown }[]
      }
      rehashedPlan.candidates[rehashedPlan.candidates.findIndex((c) => c.symbol === 'AMD')]!.request = rehashedReq
      const finalForgedPlan = rehashPlan(rehashedPlan)
      expect(
        Result.isFailure(
          reproduceJevTradingSignalBatchEvidence(scenario.observationPayload, finalForgedPlan, {
            featureFlags: v60ObservedOnFlags,
          }),
        ),
      ).toBe(true)
    }
  })
})
