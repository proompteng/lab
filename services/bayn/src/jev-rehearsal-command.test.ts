import { expect, test } from 'bun:test'
import { zstdDecompressSync } from 'node:zlib'
import { Effect, Exit, Layer, Redacted, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'

import { JevClientLive } from './jev/client'
import { makeV59Response } from './jev/v59-xenon-cutover.test-support'
import { V59XenonJevRequestSchema } from './jev/v59-xenon-jev-questions'
import { rehearseJev, rehearsalReceipt } from './jev-rehearsal-command'

const replay = (mode: 'veto' | 'wrong-model' | 'timeout' | 'rejected' | 'invalid-usage') => {
  const http = HttpClient.make((request) => {
    if (mode === 'timeout') return Effect.never
    if (request.body._tag !== 'Uint8Array') return Effect.die('Expected compressed request')
    const json = zstdDecompressSync(request.body.body).toString('utf8')
    const value = Schema.decodeUnknownSync(V59XenonJevRequestSchema)(JSON.parse(json))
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

test('matches the Bun opening AAPL fixture hash and accepts a valid veto', async () => {
  const result = await replay('veto')
  if (Exit.isFailure(result)) throw new Error('Expected a valid veto')
  expect(result.value.requestHash).toBe('a198a88176a6c0ac999d9ab10e12e3dcc752693e693a2d47e56111a1b063af04')
  const receipt = rehearsalReceipt(result, 120)
  expect(receipt).toEqual({
    check: 'bayn-jev-rehearsal',
    revision: undefined,
    status: 'PASS',
    durationMs: 120,
    usage: {
      model: 'jev-1.16.0',
      startedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      inputTokens: 1_100,
      outputTokens: 80,
    },
  })
  expect(rehearsalReceipt(result, 10_000)).toEqual({ ...receipt, status: 'FAIL', durationMs: 10_000 })
})

test.each(['wrong-model', 'timeout', 'rejected', 'invalid-usage'] as const)(
  'keeps usage unknown on %s',
  async (mode) => {
    const result = await replay(mode)
    expect(Exit.isFailure(result)).toBe(true)
    expect(rehearsalReceipt(result, 50)).toEqual({
      check: 'bayn-jev-rehearsal',
      revision: undefined,
      status: 'FAIL',
      durationMs: 50,
      usage: null,
    })
  },
)
