import { NodeRuntime } from '@effect/platform-node'
import { Clock, Config, Effect, Exit, Layer, Logger } from 'effect'

import { embeddedBuildMetadata } from './build'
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

export const rehearsalReceipt = (
  exit: Exit.Exit<Effect.Success<typeof openingInference>, unknown>,
  durationMs: number,
) => ({
  check: 'bayn-jev-rehearsal',
  revision: embeddedBuildMetadata?.sourceRevision,
  status: Exit.isSuccess(exit) && durationMs > 0 && durationMs < budget ? 'PASS' : 'FAIL',
  durationMs,
  // Keep the synthetic probe separate from trading expenses. Missing usage has no known price.
  usage: Exit.isSuccess(exit) ? exit.value.usage : null,
})

if (import.meta.main) {
  const request = Effect.gen(function* () {
    const key = yield* Config.Redacted('BAYN_JEV_API_KEY')
    const layer = JevClientLive(key, budget).pipe(
      Layer.provide(JevHttpClientLive('http://bayn-egress-proxy.bayn.svc.cluster.local:3131')),
    )
    return yield* rehearseJev(layer)
  })
  NodeRuntime.runMain(
    Effect.gen(function* () {
      const start = yield* Clock.currentTimeMillis
      const exit = yield* Effect.exit(request)
      const durationMs = (yield* Clock.currentTimeMillis) - start
      const receipt = rehearsalReceipt(exit, durationMs)
      console.log(JSON.stringify(receipt))
      if (receipt.status !== 'PASS') return yield* Effect.fail('Jev premarket request failed or expired')
    }),
  )
}
