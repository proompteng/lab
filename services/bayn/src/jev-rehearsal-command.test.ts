import { expect, test } from 'bun:test'
import { zstdDecompressSync } from 'node:zlib'
import { Effect, Exit, Layer, Redacted, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'

import { JevClientLive } from './jev/client'
import { makeV59Response } from './jev/v59-xenon-cutover.test-support'
import { V59XenonJevRequestSchema } from './jev/v59-xenon-jev-questions'
import { rehearseJev } from './jev-rehearsal-command'

const replay = (mode: 'veto' | 'wrong-model' | 'timeout') => {
  const http = HttpClient.make((request) => {
    if (mode === 'timeout') return Effect.never
    if (request.body._tag !== 'Uint8Array') return Effect.die('Expected compressed request')
    const json = zstdDecompressSync(request.body.body).toString('utf8')
    const value = Schema.decodeUnknownSync(V59XenonJevRequestSchema)(JSON.parse(json))
    const answer = makeV59Response(value, mode === 'veto' ? { brokenTape: 0.78 } : { model: 'unexpected' })
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(answer)))
  })
  const client = JevClientLive(Redacted.make('replay'), mode === 'timeout' ? 20 : 10_000).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
  )
  return Effect.runPromiseExit(rehearseJev(client))
}

test('matches the Bun opening AAPL fixture hash and accepts a valid veto', async () => {
  const result = await replay('veto')
  expect(result).toEqual(Exit.succeed('a198a88176a6c0ac999d9ab10e12e3dcc752693e693a2d47e56111a1b063af04'))
})

test.each(['wrong-model', 'timeout'] as const)('rejects %s', async (mode) => {
  expect(Exit.isFailure(await replay(mode))).toBe(true)
})
