import { expect, test } from 'bun:test'
import { zstdDecompressSync } from 'node:zlib'
import { Effect, Exit, Layer, Redacted, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'

import { JevClientLive } from './jev/client'
import { makeV59Response } from './jev/v59-xenon-cutover.test-support'
import { buildV60OrderFlowXenonQuestions, V59XenonJevRequestSchema } from './jev/v59-xenon-jev-questions'
import { UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW } from './jev/xenon-tape-context'
import { rehearseJev } from './jev-rehearsal'

const replay = (mode: 'veto' | 'wrong-model' | 'timeout' | 'rejected' | 'invalid-usage') => {
  const http = HttpClient.make((request) => {
    if (mode === 'timeout') return Effect.never
    if (request.body._tag !== 'Uint8Array') return Effect.die('Expected compressed request')
    const json = zstdDecompressSync(request.body.body).toString('utf8')
    const value = Schema.decodeUnknownSync(V59XenonJevRequestSchema)(JSON.parse(json))
    if (mode === 'veto') {
      expect(value.state.symbol).toBe('AAPL')
      expect(value.questions).toEqual(buildV60OrderFlowXenonQuestions('SHORT', 'CHART_WITH_OBSERVED_MARKET'))
      expect(value.state.candidate.direction).toBe('SHORT')
      expect(value.state.candidate.observedMarket?.minuteBars).toBe('COMPLETE')
      expect(value.state.candidate.observedMarket?.closeVsFiveMinuteVwap).toBe('UNAVAILABLE')
      expect(value.state.candidate.peerContext?.coverage).toBe('UNAVAILABLE')
      expect(value.state.candidate.tapeContext).toEqual(UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW)
      expect(value.state.candidate.marketContext?.webullBarAgreement).toBe('UNAVAILABLE')
      expect(Object.keys(value.assets)).toEqual([value.state.chart])
    }
    const answer = makeV59Response(value, mode === 'wrong-model' ? { model: 'unexpected' } : { brokenTape: 0.78 })
    if (mode === 'rejected') {
      const body = { model: value.model, usage: answer.usage, message: 'private provider text' }
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status: 429 })))
    }
    if (mode === 'invalid-usage') {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ ...answer, usage: { input_tokens: -1, output_tokens: 80 } }),
        ),
      )
    }
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(answer)))
  })
  const client = JevClientLive(Redacted.make('replay'), mode === 'timeout' ? 20 : 10_000).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
  )
  return Effect.runPromiseExit(rehearseJev(client))
}

test('rehearses the observed opening request with unavailable warm-up evidence and accepts a valid veto', async () => {
  const result = await replay('veto')
  if (Exit.isFailure(result)) throw new Error('Expected a valid veto')
  expect(result.value.requestHash).toBe('ab6f8610f89004b575574b51ebfbb3c5a77501171fde04ac6c31e6d9810c5b79')
  expect(result.value.usage).toEqual({
    model: 'jev-1.16.0',
    startedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    inputTokens: 1_100,
    outputTokens: 80,
  })
})

test.each(['wrong-model', 'timeout', 'rejected', 'invalid-usage'] as const)(
  'keeps usage unknown on %s',
  async (mode) => {
    const result = await replay(mode)
    expect(Exit.isFailure(result)).toBe(true)
  },
)
