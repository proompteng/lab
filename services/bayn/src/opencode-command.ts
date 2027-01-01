import { createServer } from 'node:http'

import { NodeHttpClient, NodeHttpServer, NodeRuntime, NodeServices } from '@effect/platform-node'
import { Config, Context, Effect, Layer, Logger, Redacted } from 'effect'
import { HttpClient } from 'effect/http'

import { serveOpenCode } from './opencode/server'
import { proxyHttpClientLayer } from './proxy-http'
import { ResearchError } from './research-inference/contract'
import { GitSourceRevisionSchema } from './schemas'

export const openCodeServerProgram = Effect.gen(function* () {
  const sourceRevision = yield* Config.schema(GitSourceRevisionSchema, 'OPENCODE_CODE_REVISION')
  const proxy = yield* Config.NonEmptyString('BAYN_EGRESS_PROXY')
  const binary = yield* Config.NonEmptyString('BAYN_OPENCODE_BINARY').pipe(Config.withDefault('/bin/opencode'))
  const client = proxyHttpClientLayer(
    proxy,
    (stage, cause) =>
      new ResearchError({
        message:
          stage === 'origin'
            ? 'OpenCode proxy must be an HTTP or HTTPS origin without credentials'
            : 'OpenCode proxy dispatcher acquisition failed',
        cause,
      }),
  )
  const upstream = Context.get(yield* Layer.build(client), HttpClient.HttpClient)
  return yield* serveOpenCode({ sourceRevision, proxy, binary }, upstream)
}).pipe(Effect.scoped)

if (import.meta.main)
  NodeRuntime.runMain(
    openCodeServerProgram.pipe(
      // @effect-diagnostics-next-line strictEffectProvide:off -- isolated NodeRuntime server composition root.
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeHttpClient.layerNodeHttp,
          NodeHttpServer.layer(createServer, { host: '0.0.0.0', port: 4096 }),
          Logger.layer([Logger.consoleJson]),
        ),
      ),
      Effect.mapError(
        (cause) => new ResearchError({ message: 'Bayn OpenCode server failed', cause: Redacted.make(cause) }),
      ),
    ),
  )
