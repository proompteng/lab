import { Effect, Exit, Layer, Logger, Redacted } from 'effect'

import { renderXenonCandidateChart } from './jev/annotated-chart-renderer'
import { pinnedChartPngGolden } from './jev/chart-runtime'
import { JevClient, JevClientLive, type JevError } from './jev/client'
import { JevHttpClientLive } from './jev/http'
import { activeJevProtocolDocument } from './jev/protocol'
import { xenonQuestionSetForProtocol } from './jev/protocol-schema'
import { buildV59XenonJevRequestCompact, decodeV59JevResponse } from './jev/v59-xenon-prompt'
import { observedMarketForCandidate } from './jev/xenon-observed-market'

const budget = activeJevProtocolDocument.inferenceValidityMs

const openingInference = Effect.gen(function* () {
  const bars = [2, 1].map((minuteBeforeWindowEnd) => ({
    minuteBeforeWindowEnd,
    open: 100,
    high: 101,
    low: 99,
    close: 100.2,
    volume: 5000,
  }))
  // Exercise the same warm-up path as a real 09:32 entry without consulting market or account data.
  const windowEndAt = '2026-01-05T14:32:00.000Z'
  const windowEndMs = Date.parse(windowEndAt)
  const symbol = 'AAPL'
  const side = 'SHORT'
  const stopBps = 150
  const tag = 'F1_MEGA_HEDGE'
  const featureInputs = {
    symbol,
    observedMarket: observedMarketForCandidate({
      technical: undefined,
      symbol,
      windowEndMs,
      observedAtMs: windowEndMs,
      lastBarAtMs: windowEndMs - 60_000,
      lastCloseMicros: 100_200_000n,
      hasMinuteGaps: false,
    }),
    tag,
    side,
    stopBps,
    rawSignalValue: 350.2,
    atr10Bps: 180,
    volScale: 1,
    dvol10Usd: 9_450_000,
    tobUsd: 45_000,
    spreadBps: 2,
    wideRecovered: false,
  } as const
  // A synthetic chart is not a trading observation. Exercise the real renderer and wire contract
  // without manufacturing a quote, funding or a verified entry source.
  const prior = pinnedChartPngGolden.bars.map((bar) => ({
    ...bar,
    minuteBeforeWindowEnd: bars.length + 1 + bar.minuteBeforeWindowEnd,
  }))
  const chart = yield* Effect.fromResult(
    renderXenonCandidateChart([...prior, ...bars], {
      referencePrice: bars.at(-1)!.close,
      sessionStartIndex: prior.length,
      direction: side,
      stopPrice: 101.71,
      stopBps,
      lookbackStartIndex: prior.length,
      lookbackEndIndex: prior.length + bars.length - 1,
      geometry: 'v60_focused',
      windowMinutes: prior[0]!.minuteBeforeWindowEnd,
      lookbackStartMinuteBeforeWindowEnd: bars.length,
      lookbackEndMinuteBeforeWindowEnd: 1,
    }),
  )
  const { request, requestHash } = yield* Effect.fromResult(
    buildV59XenonJevRequestCompact({
      features: featureInputs,
      pngBase64: chart.dataBase64,
      pngHash: chart.pngHash,
      questionSet: xenonQuestionSetForProtocol(activeJevProtocolDocument),
    }),
  )
  const jev = yield* JevClient
  const inference = yield* jev.evaluate(request, budget)
  const { usage } = yield* Effect.fromResult(decodeV59JevResponse(request, inference.response))
  return {
    requestHash,
    usage: {
      model: request.model,
      startedAt: inference.startedAt,
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
    },
  }
}).pipe(Effect.timeout(budget))

export const rehearseJev = (client: Layer.Layer<JevClient, JevError>) =>
  Effect.scoped(
    Layer.build(Layer.merge(client, Logger.layer([]))).pipe(
      Effect.flatMap((context) => Effect.provide(openingInference, context)),
    ),
  )

export type JevRehearsalUsage = Effect.Success<typeof openingInference>['usage']

export const makeJevRehearsalProbe = (key: Redacted.Redacted<string>, proxy: string) => {
  const client = JevClientLive(key, budget).pipe(Layer.provide(JevHttpClientLive(proxy)))
  return async (signal: AbortSignal): Promise<JevRehearsalUsage | null> => {
    const exit = await Effect.runPromiseExit(rehearseJev(client), { signal })
    // Missing or rejected usage has no known price. Never return provider text or credentials to the journal.
    return Exit.isSuccess(exit) ? exit.value.usage : null
  }
}
