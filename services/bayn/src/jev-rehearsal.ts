import { Effect, Exit, Layer, Logger, Redacted } from 'effect'

import {
  computeCausalSessionVwap,
  computeXenonBoundedExcursionPrice,
  renderXenonCandidateChart,
} from './jev/annotated-chart-renderer'
import { JevClient, JevClientLive, type JevError } from './jev/client'
import { JevHttpClientLive } from './jev/http'
import { candidateJevProtocolV59Document } from './jev/protocol'
import { buildV59XenonJevRequest, decodeV59JevResponse } from './jev/v59-xenon-jev-questions'

const budget = candidateJevProtocolV59Document.inferenceValidityMs

const openingInference = Effect.gen(function* () {
  const bars = [2, 1].map((minuteBeforeWindowEnd) => ({
    minuteBeforeWindowEnd,
    open: 100,
    high: 101,
    low: 99,
    close: 100.2,
    volume: 5000,
  }))
  const side = 'SHORT'
  const stopBps = 150
  const chart = yield* Effect.fromResult(
    renderXenonCandidateChart(bars, {
      referencePrice: 100.2,
      stopPrice: 101.71,
      stopBps,
      direction: side,
      vwapSeries: computeCausalSessionVwap(bars),
      lookbackStartIndex: 0,
      lookbackEndIndex: 1,
      favorableExcursionPrice: computeXenonBoundedExcursionPrice(100.2, side, stopBps),
    }),
  )
  const { request, requestHash } = yield* Effect.fromResult(
    buildV59XenonJevRequest({
      pngBase64: chart.dataBase64,
      pngHash: chart.pngHash,
      features: {
        symbol: 'AAPL',
        tag: 'F1_MEGA_HEDGE',
        side,
        stopBps,
        rawSignalValue: 350.2,
        atr10Bps: 180,
        volScale: 1,
        dvol10Usd: 9_450_000,
        tobUsd: 45_000,
        spreadBps: 2,
        wideRecovered: false,
      },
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
