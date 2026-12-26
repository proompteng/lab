import { isCompositeState } from './composite-scoring'
import { equityMacroContext } from './v47-equity-policy'
import {
  hasBoxChartProtocol,
  hasRiskSymmetryProtocol,
  hasCompositeEntryProtocol,
  usesTimedAlphaFilter,
} from './protocol-features'
import { nativeChartInference as retainedChartInference } from './retained-chart.test-support'
import type { ChartStageCodecs, ChartCheckpointCodecs } from './staged-checkpoint'
import { Clock, Effect, Layer, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { operationalError } from '../errors'
import { makeNativeChartEvidence } from './chart-evidence'
import { makeInitialChartStageRequest, stagedChartAssessments } from './staged-chart-questions'
import * as retainedJevChartStages from './retained-jev-staged-chart-questions'
import { candleProjection } from './chart-projection'
import { ChartSourceSchema } from './chart-evidence'
import { makeChartSourceCandidates } from './entry-proposals'
import type { ChartDecisionSource } from './chart-questions'
import {
  makeStagedDispatchClaim,
  makeStagedTerminalReceipt,
  makeStagedSkipReceipt,
  stageResponseIdentity,
  type StagedCheckpoint,
  type StagedTerminalReceipt,
} from './staged-checkpoint'
import { decodeJevResponse, prepareJevRequest, type JevRequest, type JevResponse } from './contract'
import { JevClient } from './client'
import { utcInstantFromEpochMillis } from '../time'
import { EntryInferenceJournal, deriveEntryDispositionForChart, type EntryInferenceCompletion } from './entry-inference'
import { makeEntryJudgmentRequest } from './entry-questions'
import type { EntryInferenceMaterial } from './entry-inference-input'
import { makeJevEvaluationRequest, type JevEvaluationRequest } from './evidence'
import { EntryAblationSelection, prepareEntryInferenceInput } from './entry-inference-input'
import { jevEntryPriceAllowances } from './entry-economics'
import { defaultJevProtocolDocument, retainedJevProtocolV46Document, JevProtocolSchema } from './protocol'

export const entryEvaluationRequestFixture = (
  observedAt = '2026-10-25T07:00:32.000Z',
  symbol = 'AAPL',
  selectionPolicy?: EntryAblationSelection,
  protocol: typeof JevProtocolSchema.Type = symbol.includes('/')
    ? retainedJevProtocolV46Document
    : defaultJevProtocolDocument,
) => {
  const windowEndAt = new Date(Math.floor(Date.parse(observedAt) / 60_000) * 60_000).toISOString()
  const bars = [
    ...(hasCompositeEntryProtocol(protocol)
      ? [{ minuteBeforeWindowEnd: 5, open: 100, high: 101, low: 99, close: 100, volume: 100 }]
      : []),
    { minuteBeforeWindowEnd: 4, open: 100, high: 103, low: 97, close: 101, volume: 100 },
    { minuteBeforeWindowEnd: 3, open: 101, high: 102, low: 99, close: 100, volume: 100 },
    {
      minuteBeforeWindowEnd: 2,
      open: 103,
      high:
        protocol.schemaVersion === 'bayn.jev.protocol.v43' ||
        protocol.schemaVersion === 'bayn.jev.protocol.v44' ||
        protocol.schemaVersion === 'bayn.jev.protocol.v45' ||
        usesTimedAlphaFilter(protocol)
          ? 115
          : protocol.schemaVersion === 'bayn.jev.protocol.v42'
            ? 113
            : 108,
      low: 102,
      close: 104,
      volume: 100,
    },
    { minuteBeforeWindowEnd: 1, open: 104, high: 105, low: 103, close: 104, volume: 100 },
  ]
  const allowances = jevEntryPriceAllowances(protocol, symbol)
  const prepared = Result.getOrThrow(
    prepareEntryInferenceInput({
      ...(selectionPolicy === undefined
        ? { schemaVersion: 'bayn.entry-inference-input.v8' }
        : { schemaVersion: 'bayn.entry-ablation-input.v1', selectionPolicy }),
      numericalState: {
        schemaVersion: protocol.inputDefinition,
        webullContext: null,
        entryEconomics: {
          maximumEntryQuoteDriftBps: hasRiskSymmetryProtocol(protocol) ? allowances.quoteDriftBps : 0,
          maximumEntryLimitSlippageBps: hasRiskSymmetryProtocol(protocol) ? allowances.limitSlippageBps : 0,
        },
        task: { decisionPurpose: 'ENTRY' },
        ...(hasCompositeEntryProtocol(protocol)
          ? { macro: Result.getOrThrow(equityMacroContext([], observedAt)) }
          : {}),
        candidate: {
          symbol,
          bars1m: bars,
          ...(hasCompositeEntryProtocol(protocol) ? { priceWindow: { expectedBarCount: bars.length } } : {}),
        },
        session: { completedBarWindowEndsAt: windowEndAt },
      },
      chartSource: { symbol, windowEndAt, bars },
      protocol,
      funding: { bidMicros: '104000000', askMicros: '104020000', capitalMicros: '100000000000', cryptoFeeTier: null },
    }),
  )
  return Result.getOrThrow(
    makeJevEvaluationRequest({
      schemaVersion: 'bayn.jev-evaluation-request.v3',
      cycleId: 'a'.repeat(64),
      authorityGenerationHash: 'b'.repeat(64),
      snapshotId: 'c'.repeat(64),
      symbol,
      observedAt,
      expiresAt: new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString(),
      request: prepared.input,
      requestHash: prepared.requestHash,
    }),
  )
}

export const chartInferenceFixture = (input: EntryInferenceMaterial, at: string) => {
  const chart = Result.getOrThrow(makeNativeChartEvidence(input.chartSource))
  const prepared = Result.getOrThrow(
    (hasBoxChartProtocol(input.protocol)
      ? makeInitialChartStageRequest
      : retainedJevChartStages.makeInitialChartStageRequest)({
      chart,
      protocol: input.protocol,
      funding: input.funding,
    }),
  )
  return nativeChartInference(prepared.request, at, { chart, protocol: input.protocol, funding: input.funding })
}

export const nativeChartInference = (raw: unknown, at: string, fixture?: ChartDecisionSource) => {
  const prepared = Result.getOrThrow(prepareJevRequest(raw))
  if (Object.values(prepared.request.questions).some((question) => question.type === 'box')) {
    const evidence = prepared.request.state
    if (fixture === undefined && typeof evidence === 'object' && evidence !== null && 'bidGuide' in evidence) {
      const answers = Object.fromEntries(
        ['support', 'resistance', 'base'].flatMap((name) => [
          [`${name}_present`, { type: 'noul', noul: 0.9 }],
          [
            `${name}_region`,
            {
              type: 'box',
              box: {
                left: 0,
                right: name === 'base' ? 0.95 : 1,
                top: name === 'support' ? 0.64 : 0,
                bottom: name === 'resistance' ? 0.05 : 0.67,
              },
              confidence: 1,
            },
          ],
        ]),
      )
      const response = Result.getOrThrow(
        decodeJevResponse(prepared.request, {
          model: prepared.request.model,
          answers,
          usage: { input_tokens: 100, output_tokens: 0 },
        }),
      )
      return {
        requestHash: prepared.requestHash,
        responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
        startedAt: at,
        completedAt: at,
        response,
      }
    }
    const state =
      fixture === undefined
        ? Schema.decodeUnknownSync(
            Schema.Struct({
              source: Schema.Struct({
                ...ChartSourceSchema.fields,
                bidUsd: Schema.Number,
              }),
            }),
          )(prepared.request.state)
        : { source: { ...fixture.chart, bidUsd: Number(fixture.funding.bidMicros) / 1_000_000 } }
    const chart =
      fixture?.chart ??
      Result.getOrThrow(
        makeNativeChartEvidence({
          symbol: state.source.symbol,
          windowEndAt: state.source.windowEndAt,
          bars: state.source.bars,
        }),
      )
    const projected = candleProjection(chart.bars)
    const candidates = makeChartSourceCandidates({
      chart,
      bidMicros: BigInt(Math.round(state.source.bidUsd * 1_000_000)),
    })
    const support = chart.bars
      .filter((bar) => candidates.supportBarIds.includes(bar.id))
      .toSorted((a, b) => a.low - b.low)[0]
    const resistance = chart.bars
      .filter((bar) => candidates.resistanceBarIds.includes(bar.id))
      .toSorted((a, b) => b.high - a.high)[0]
    const lastBase = candidates.baseWindows.at(-1)
    const base = candidates.baseWindows.find((window) => window.lastBarId === lastBase?.lastBarId)
    const sets = {
      support: projected.bars.filter((bar) => bar.source.id === support?.id),
      resistance: projected.bars.filter((bar) => bar.source.id === resistance?.id),
      base: projected.bars.filter(
        (bar) => base !== undefined && bar.source.id >= base.firstBarId && bar.source.id <= base.lastBarId,
      ),
    }
    const answers = Object.fromEntries(
      Object.entries(sets).flatMap(([name, selected]) => {
        const chosen = selected.length === 0 ? projected.bars.slice(0, 1) : selected
        const box = {
          left: (Math.min(...chosen.map((bar) => bar.x)) - 1) / projected.width,
          right: (Math.max(...chosen.map((bar) => bar.x)) + 1) / projected.width,
          top: (Math.min(...chosen.map((bar) => bar.high)) - 1) / projected.height,
          bottom: (Math.max(...chosen.map((bar) => bar.low)) + 1) / projected.height,
        }
        return [
          [`${name}_present`, { type: 'noul', noul: selected.length === 0 ? 0.1 : 0.9 }],
          [`${name}_region`, { type: 'box', box, confidence: 1 }],
        ]
      }),
    )
    const response = Result.getOrThrow(
      decodeJevResponse(prepared.request, {
        model: prepared.request.model,
        answers,
        usage: { input_tokens: 100, output_tokens: 0 },
      }),
    )
    return {
      requestHash: prepared.requestHash,
      responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
      startedAt: at,
      completedAt: at,
      response,
    }
  }
  const Source = Schema.Struct({
    bars: Schema.Array(Schema.Struct({ id: Schema.String, low: Schema.Number, high: Schema.Number })).check(
      Schema.isMinLength(1),
    ),
  })
  const state = Schema.decodeUnknownSync(
    Schema.Union([Schema.Struct({ source: Source }), Schema.Struct({ source: Schema.Struct({ source: Source }) })]),
  )(prepared.request.state)
  const source = 'bars' in state.source ? state.source : state.source.source
  const answers = Object.fromEntries(
    Object.entries(prepared.request.questions).map(([name, question]) => {
      if (question.type === 'noul') return [name, { type: 'noul', noul: 0.9 }]
      if (question.type !== 'choice') throw new Error('Unexpected chart fixture question')
      const eligible = source.bars.filter((bar) => bar.id in question.criteria)
      const anchor =
        name === 'support_anchor'
          ? eligible.reduce<(typeof eligible)[number] | undefined>(
              (left, right) => (left === undefined || right.low < left.low ? right : left),
              undefined,
            )
          : name === 'resistance_anchor'
            ? eligible.reduce<(typeof eligible)[number] | undefined>(
                (left, right) => (left === undefined || right.high > left.high ? right : left),
                undefined,
              )
            : name === 'base_last_bar'
              ? eligible.at(-1)
              : eligible[0]
      if (anchor === undefined) throw new Error('Missing fixture chart anchor')
      return [
        name,
        {
          type: 'choice',
          choice: anchor.id,
          confidence: 1,
          probabilities: Object.fromEntries(
            Object.keys(question.criteria).map((value) => [value, value === anchor.id ? 1 : 0]),
          ),
        },
      ]
    }),
  )
  const response = Result.getOrThrow(
    decodeJevResponse(prepared.request, {
      model: prepared.request.model,
      answers,
      usage: { input_tokens: 100, output_tokens: 0 },
    }),
  )
  return {
    requestHash: prepared.requestHash,
    responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
    startedAt: at,
    completedAt: at,
    response,
  }
}

export const chartAssessmentsFixture = (source: ChartDecisionSource, at = source.chart.windowEndAt) => {
  const stages = hasBoxChartProtocol(source.protocol)
    ? { makeInitialChartStageRequest, stagedChartAssessments }
    : retainedJevChartStages
  const initial = Result.getOrThrow(stages.makeInitialChartStageRequest(source))
  const chart = nativeChartInference(initial.request, at, source)
  const next =
    'makeSelectedBaseStartStageRequest' in stages
      ? Result.getOrThrow(stages.makeSelectedBaseStartStageRequest(source, stageResponseIdentity(chart)))
      : null
  const baseStart = next?.status === 'PREPARED' ? nativeChartInference(next.request, at) : null
  return Result.getOrThrow(
    stages.stagedChartAssessments(
      source,
      stageResponseIdentity(chart),
      baseStart === null ? null : stageResponseIdentity(baseStart),
    ),
  )
}

export const chartProviderFixture: JevClient['Service'] = {
  evaluate: (raw) =>
    Clock.currentTimeMillis.pipe(Effect.map((at) => nativeChartInference(raw, utcInstantFromEpochMillis(at)))),
}

export const entryProviderFixture = (
  entry: JevClient['Service'],
  chart: JevClient['Service'] = chartProviderFixture,
): JevClient['Service'] => ({
  evaluate: (raw, budgetMs) =>
    typeof raw === 'object' && raw !== null && 'assets' in raw && 'state' in raw && !isCompositeState(raw.state)
      ? chart.evaluate(raw, budgetMs)
      : entry.evaluate(raw, budgetMs),
})

export const entryInferenceFixtureLayer = Layer.sync(EntryInferenceJournal, () => {
  const saved = new Map<string, string>()
  const claims = new Map<string, string>()
  const recordHandoff = (handoff: import('./entry-inference').EntryHandoff) =>
    Effect.suspend(() => {
      const previous = saved.get(handoff.requestId)
      if (previous !== undefined && previous !== handoff.handoffHash)
        return Effect.fail(
          operationalError({
            component: 'database',
            operation: 'test-handoff',
            message: 'Fixture handoff is immutable',
          }),
        )
      saved.set(handoff.requestId, handoff.handoffHash)
      return Effect.succeed({ dispatchAllowed: previous === undefined })
    })
  const recordClaim = (claim: import('./staged-checkpoint').StagedDispatchClaim) =>
    Effect.sync(() => {
      const key = `${claim.requestId}:${claim.stage}`
      const prior = claims.get(key)
      claims.set(key, claim.claimHash)
      return { dispatchAllowed: prior === undefined }
    })
  const journal: typeof EntryInferenceJournal.Service = {
    recordVisualClaims: (inputs) =>
      Effect.forEach(inputs, (claim) =>
        recordClaim(claim).pipe(Effect.map((result) => ({ requestId: claim.requestId, ...result }))),
      ),
    recordTransitions: (inputs) =>
      Effect.forEach(inputs, (input) =>
        Effect.gen(function* () {
          const requestId = input.terminal === null ? input.successor.handoff.requestId : input.terminal.requestId
          const successor = input.successor
          const result =
            successor.kind === 'NONE' ? { dispatchAllowed: false } : yield* recordHandoff(successor.handoff)
          return { requestId, ...result }
        }),
      ),
  }
  return journal
})

export const fixtureEntryAnswers = (
  request: Pick<JevRequest, 'questions' | 'state'>,
  probability: (name: string) => number,
) => {
  const answers: Record<string, JevResponse['answers'][string]> = {}
  for (const [name, question] of Object.entries(request.questions)) {
    if (question.type === 'score') {
      const { symbol } = Schema.decodeUnknownSync(Schema.Struct({ symbol: Schema.String }))(request.state)
      // The two-candidate fixture gives AAPL the stronger chart, independent of capital or loss.
      const score = symbol === 'AAPL' ? 4 : 3
      answers[name] = {
        type: 'score',
        score,
        confidence: 1,
        probabilities: Object.fromEntries(question.criteria.map((_, index) => [index, Number(index === score)])),
        legend: Object.fromEntries(question.criteria.map((text, index) => [index, text])),
      }
    } else if (question.type === 'choice') {
      answers[name] = {
        type: 'choice',
        choice: 'clean_trend_continuation',
        confidence: 1,
        probabilities: { clean_trend_continuation: 1, range_breakout: 0, choppy_range: 0, exhaustion_reversal: 0 },
      }
    } else if (question.type === 'noul') answers[name] = { type: 'noul', noul: probability(name) }
    else throw new Error('Unexpected entry fixture question')
  }
  return answers
}

export const fixtureShortAnswers = (request: JevRequest, selected = true) =>
  fixtureEntryAnswers(request, (name) =>
    selected &&
    (name.includes('resistance_rejection') || name.includes('base_breakdown')) &&
    !name.endsWith('_target_obstructed')
      ? 0.9
      : 0.1,
  )

export const shortEntryInferenceFixture = (raw: unknown) =>
  Effect.gen(function* () {
    const prepared = yield* Effect.fromResult(prepareJevRequest(raw))
    const state = prepared.request.state
    const selected = typeof state === 'object' && state !== null && 'symbol' in state && state['symbol'] === 'AAPL'
    const response = yield* Effect.fromResult(
      decodeJevResponse(prepared.request, {
        model: prepared.request.model,
        answers: fixtureShortAnswers(prepared.request, selected),
        usage: { input_tokens: 200, output_tokens: 0 },
      }),
    )
    const completedAt = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
    return {
      requestHash: prepared.requestHash,
      responseHash: yield* Effect.fromResult(canonicalHashV1Result(response)),
      startedAt: completedAt,
      completedAt,
      response,
    }
  }).pipe(Effect.orDie)

export const entryCompletionFixture = (
  request: Pick<JevEvaluationRequest, 'requestId' | 'requestHash' | 'observedAt' | 'expiresAt'> & {
    readonly request: EntryInferenceMaterial
  },
  at = request.observedAt,
  support = 0.9,
): EntryInferenceCompletion => {
  const checkpoint = stagedCheckpointFixture(request, at)
  const chart = checkpoint.terminals.find((row) => row.stage === 'CHART')
  if (chart?.outcome.status !== 'RECEIVED') throw new Error('Expected fixture chart response')
  const base = checkpoint.terminals.find((row) => row.stage === 'BASE_START')
  const skip = checkpoint.skips[0]
  const baseStart = base?.outcome ?? (skip === undefined ? null : { status: 'NOT_REQUESTED' as const, skip })
  if (baseStart === null && !hasBoxChartProtocol(request.request.protocol))
    throw new Error('Expected fixture base outcome')
  const nativeChart = Result.getOrThrow(makeNativeChartEvidence(request.request.chartSource))
  const assessments = Result.getOrThrow(
    (hasBoxChartProtocol(request.request.protocol)
      ? stagedChartAssessments
      : retainedJevChartStages.stagedChartAssessments)(
      { chart: nativeChart, protocol: request.request.protocol, funding: request.request.funding },
      stageResponseIdentity(chart.outcome.inference),
      baseStart?.status === 'RECEIVED' ? stageResponseIdentity(baseStart.inference) : null,
    ),
  )
  const disposition = Result.getOrThrow(
    deriveEntryDispositionForChart(
      request.request,
      chart.outcome.inference,
      nativeChart,
      assessments,
      makeEntryJudgmentRequest,
    ),
  )
  const material = {
    requestId: request.requestId,
    inputHash: request.requestHash,
    visualRequestHash: disposition.visual.requestHash,
    recordedAt: at,
    disposition,
  }

  const bound =
    baseStart === null
      ? { ...material, schemaVersion: 'bayn.entry-handoff.v5' as const }
      : { ...material, schemaVersion: 'bayn.entry-handoff.v4' as const, baseStart }
  const handoff = { ...bound, handoffHash: Result.getOrThrow(canonicalHashV1Result(bound)) }
  if (disposition.status !== 'READY') return { handoff, completedAt: at, jev: { status: 'NOT_REQUESTED' } }
  if (request.request.schemaVersion === 'bayn.entry-ablation-input.v1')
    return { handoff, completedAt: at, jev: { status: 'OMITTED_BY_POLICY' } }
  const prepared = Result.getOrThrow(prepareJevRequest(disposition.jevRequest))
  const response = Result.getOrThrow(
    decodeJevResponse(prepared.request, {
      model: prepared.request.model,
      answers: fixtureEntryAnswers(prepared.request, (name) =>
        name.endsWith('_target_obstructed') ? 1 - support : support,
      ),
      usage: { input_tokens: 200, output_tokens: 0 },
    }),
  )
  return {
    handoff,
    completedAt: at,
    jev: {
      status: 'RECEIVED',
      inference: {
        requestHash: prepared.requestHash,
        responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
        startedAt: at,
        completedAt: at,
        response,
      },
    },
  }
}

export const stagedCheckpointFixture = (
  request: Pick<JevEvaluationRequest, 'requestId' | 'observedAt' | 'expiresAt'> & {
    readonly request: EntryInferenceMaterial
  },
  at = request.observedAt,
  stages: ChartCheckpointCodecs = hasBoxChartProtocol(request.request.protocol)
    ? { makeInitialChartStageRequest }
    : retainedJevChartStages,
): Omit<StagedCheckpoint, 'terminals'> & {
  readonly terminals: readonly Extract<
    StagedTerminalReceipt,
    { readonly schemaVersion: 'bayn.staged-terminal-receipt.v1' }
  >[]
} => {
  const chart = Result.getOrThrow(makeNativeChartEvidence(request.request.chartSource))
  const initial = Result.getOrThrow<
    Result.Result.Success<ReturnType<ChartStageCodecs['makeInitialChartStageRequest']>>,
    Result.Result.Failure<ReturnType<ChartStageCodecs['makeInitialChartStageRequest']>>
  >(
    stages.makeInitialChartStageRequest({
      chart,
      protocol: request.request.protocol,
      funding: request.request.funding,
    }),
  )
  const claim = Result.getOrThrow(
    makeStagedDispatchClaim({
      schemaVersion: 'bayn.staged-dispatch-claim.v1',
      stage: 'CHART',
      requestId: request.requestId,
      providerRequestHash: initial.requestHash,
      predecessorHash: null,
      selectedEnd: null,
      claimedAt: at,
      expiresAt: request.expiresAt,
    }),
  )
  const infer = initial.request.model === 'gpt-6-luna' ? retainedChartInference : nativeChartInference
  const visual = infer(initial.request, at, {
    chart,
    protocol: request.request.protocol,
    funding: request.request.funding,
  })
  const terminal = Result.getOrThrow(
    makeStagedTerminalReceipt({
      schemaVersion: 'bayn.staged-terminal-receipt.v1',
      stage: 'CHART',
      requestId: request.requestId,
      claimHash: claim.claimHash,
      recordedAt: at,
      outcome: { status: 'RECEIVED', inference: visual },
    }),
  )
  if (stages.makeSelectedBaseStartStageRequest === undefined)
    return { claims: [claim], terminals: [terminal], skips: [] }
  const computed = stages.makeSelectedBaseStartStageRequest(
    { chart, protocol: request.request.protocol, funding: request.request.funding },
    stageResponseIdentity(visual),
  )
  if (computed._tag === 'Failure') throw computed.failure
  const next = computed.success
  if (next.status === 'NOT_REQUESTED') {
    const skip = Result.getOrThrow(
      makeStagedSkipReceipt({
        schemaVersion: 'bayn.staged-skip-receipt.v1',
        stage: 'BASE_START',
        requestId: request.requestId,
        predecessorHash: terminal.terminalHash,
        reason: next.reason,
        recordedAt: at,
      }),
    )
    return { claims: [claim], terminals: [terminal], skips: [skip] }
  }
  const baseClaim = Result.getOrThrow(
    makeStagedDispatchClaim({
      schemaVersion: 'bayn.staged-dispatch-claim.v1',
      stage: 'BASE_START',
      requestId: request.requestId,
      providerRequestHash: next.requestHash,
      predecessorHash: terminal.terminalHash,
      selectedEnd: next.selectedEnd,
      claimedAt: at,
      expiresAt: request.expiresAt,
    }),
  )
  const baseTerminal = Result.getOrThrow(
    makeStagedTerminalReceipt({
      schemaVersion: 'bayn.staged-terminal-receipt.v1',
      stage: 'BASE_START',
      requestId: request.requestId,
      claimHash: baseClaim.claimHash,
      recordedAt: at,
      outcome: { status: 'RECEIVED', inference: infer(next.request, at) },
    }),
  )
  return { claims: [claim, baseClaim], terminals: [terminal, baseTerminal], skips: [] }
}
