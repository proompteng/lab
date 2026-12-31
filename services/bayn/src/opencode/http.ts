import { NodeHttpClient } from '@effect/platform-node'
import * as Undici from '@effect/platform-node/Undici'
import { Effect, Layer, Redacted } from 'effect'

import { decodeBrokerProxyUrl } from '../proxy-url'
import { ResearchError } from '../research-inference/contract'

interface ProxyDependencies {
  readonly create: (url: string) => Undici.Dispatcher
  readonly destroy: (dispatcher: Undici.Dispatcher) => Promise<void>
}

export const openCodeProxyKeepAliveTimeoutMs = 65_000
export const openCodeProxyKeepAliveMaxTimeoutMs = 120_000
export const openCodeProxyMaxConnections = 8

export const openCodeProxyAgentOptions = (uri: string): Undici.ProxyAgent.Options => ({
  uri,
  keepAliveTimeout: openCodeProxyKeepAliveTimeoutMs,
  keepAliveMaxTimeout: openCodeProxyKeepAliveMaxTimeoutMs,
  connections: openCodeProxyMaxConnections,
})

export const OpenCodeHttpClientLive = (
  proxyUrl: string,
  dependencies: ProxyDependencies = {
    create: (uri) => new Undici.ProxyAgent(openCodeProxyAgentOptions(uri)),
    destroy: (dispatcher) => dispatcher.destroy(),
  },
) =>
  NodeHttpClient.layerUndiciNoDispatcher.pipe(
    Layer.provide(
      Layer.effect(
        NodeHttpClient.Dispatcher,
        Effect.acquireRelease(
          Effect.fromResult(decodeBrokerProxyUrl(proxyUrl)).pipe(
            Effect.mapError(
              (cause) =>
                new ResearchError({
                  message: 'OpenCode proxy must be an HTTP or HTTPS origin without credentials',
                  cause: Redacted.make(cause),
                }),
            ),
            Effect.flatMap((origin) =>
              Effect.try({
                try: () => dependencies.create(origin),
                catch: (cause) =>
                  new ResearchError({
                    message: 'OpenCode proxy dispatcher acquisition failed',
                    cause: Redacted.make(cause),
                  }),
              }),
            ),
          ),
          (dispatcher) => Effect.promise(() => dependencies.destroy(dispatcher)),
        ),
      ),
    ),
  )
