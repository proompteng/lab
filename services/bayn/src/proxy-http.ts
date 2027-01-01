import { NodeHttpClient } from '@effect/platform-node'
import * as Undici from '@effect/platform-node/Undici'
import { Effect, Layer, Redacted } from 'effect'

import { decodeBrokerProxyUrl } from './proxy-url'

export interface ProxyDependencies {
  readonly create: (url: string) => Undici.Dispatcher
  readonly destroy: (dispatcher: Undici.Dispatcher) => Promise<void>
}

const proxyConnectTimeoutMs = 4_500

export const proxyAgentOptions = (uri: string): Undici.ProxyAgent.Options => ({
  uri,
  // Keep tunnels warm across the one-minute bar cadence, with a bounded upstream burst.
  keepAliveTimeout: 65_000,
  keepAliveMaxTimeout: 120_000,
  connections: 8,
  // Skip Undici's HTTP/2 protocol probe gate so concurrent tunnels open in parallel on cold pools.
  allowH2: false,
  // Exceeds Squid's 4s connect_timeout so real 503 responses arrive before the client aborts.
  connectTimeout: proxyConnectTimeoutMs,
  // Bound stalled HTTP CONNECT responses instead of inheriting Undici's 300s default pool headersTimeout.
  clientFactory: (origin, opts) =>
    new Undici.Pool(origin, {
      ...opts,
      headersTimeout: proxyConnectTimeoutMs,
      bodyTimeout: proxyConnectTimeoutMs,
    }),
})

const defaultProxy: ProxyDependencies = {
  create: (uri) => new Undici.ProxyAgent(proxyAgentOptions(uri)),
  destroy: (dispatcher) => dispatcher.destroy(),
}

export const proxyHttpClientLayer = <E>(
  proxyUrl: string,
  failure: (stage: 'origin' | 'dispatcher', cause: Redacted.Redacted<unknown>) => E,
  dependencies: ProxyDependencies = defaultProxy,
) => {
  const acquire = Effect.fromResult(decodeBrokerProxyUrl(proxyUrl)).pipe(
    Effect.mapError((cause) => failure('origin', Redacted.make(cause))),
    Effect.flatMap((origin) =>
      Effect.try({
        try: () => dependencies.create(origin),
        catch: (cause) => failure('dispatcher', Redacted.make(cause)),
      }),
    ),
  )
  const dispatcher = Effect.acquireRelease(acquire, (agent) => Effect.promise(() => dependencies.destroy(agent)))
  return NodeHttpClient.layerUndiciNoDispatcher.pipe(Layer.provide(Layer.effect(NodeHttpClient.Dispatcher, dispatcher)))
}
